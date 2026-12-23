// 后台服务 - 以 chrome.storage.local 为唯一数据源，按 jobId 合并去重
// 注意：Service Worker 里没有 DOM，无法使用 URL.createObjectURL 生成下载链接。
// 因此导出统一交给扩展页面 export.html 处理，这里只负责数据聚合。

const STORAGE_KEY = 'jobs';
const PROFILE_KEY = 'profile';
const PROFILE_VERSION_KEY = 'profileVersion';
const PROVIDER_KEY = 'provider';
// 侧边栏是长驻页面，但内容脚本活在标签页里：进度与日志都落到 storage，
// 切标签页 / 关面板 / 面板重开都能接着看到，不会因为"当前活动标签变了"而消失。
const PROGRESS_KEY = 'progress';
const LOG_KEY = 'logs';
const LOG_LIMIT = 200;
// 批量 AI 打分的任务状态。与 PROGRESS_KEY（补全详情）分开存：
// 两件事可能同时进行，共用一个键会互相覆盖进度。
const QUEUE_KEY = 'scoreTask';
const SCORES_KEY = 'scores';
// 批量沟通（B 档）。三个键各有分工：
// applyTask 是带游标的队列表，applyLog 是按天计数与同公司去重，greeted 是永久痕迹。
const APPLY_KEY = 'applyTask';
const APPLY_LOG_KEY = 'applyLog';
const GREETED_KEY = 'greeted';
const APPLY_CONFIG_KEY = 'applyConfig';
// 「校验下架」任务状态。与 PROGRESS_KEY（补全）分开存：两者可以先后跑，
// 但进度与计数含义完全不同，混用会让侧边栏把校验当成补全在刷进度。
const VALIDATE_KEY = 'validateTask';
// 数据页为单条打招呼开的标签页。只用来判断「这个页面是不是我开的」，
// 关的时候只认登记过的 id，用户自己打开的详情页永远不在这个表里。
const GREET_TABS_KEY = 'greetTabs';
// 发出去之后先让人看清浮层上的结果，再收页面。关太快会显得像闪退。
const CLOSE_DELAY = 1800;
// 聊天新消息提醒的去重表。service worker 随时可能被回收，冷启动后还认「刚弹过的」，
// 避免列表重渲染或页面刷新把同一条消息再弹一遍。
const CHAT_RECENT_KEY = 'chatNotifyRecent';
// 需要人判断的结论（待确认、预设语不一致）留足阅读时间
const HOLD_DELAY = 5000;

// ---- 后台日志 ----
// Service Worker 有独立控制台（chrome://extensions → 本扩展 → 检查视图 Service Worker）。
// 页面控制台只能看到内容脚本那一侧，而「游标怎么走、什么时候熔断、关了哪个 tab」
// 这些决策全发生在这里，排查问题时两边都要看。
const BLOG_TAG = '[BOSS助手·后台]';
const BLOG_STYLE = 'background:#2b6cb0;color:#fff;padding:1px 5px;border-radius:3px';
function blog() {
  try {
    const args = Array.prototype.slice.call(arguments);
    console.log.apply(console, ['%c' + BLOG_TAG, BLOG_STYLE].concat(args));
  } catch (error) {
    /* 日志失败不影响业务 */
  }
}
function bwarn() {
  try {
    const args = Array.prototype.slice.call(arguments);
    console.warn.apply(console, ['%c' + BLOG_TAG, 'background:#c05621;color:#fff;padding:1px 5px;border-radius:3px'].concat(args));
  } catch (error) {
    /* 同上 */
  }
}

// ---- 侧边栏「控制台」日志 ----
// blog 写到 Service Worker 控制台，只有排查的人才会去开；侧边栏那个常驻控制台
// 读的是 storage 的 logs 键（和补全进度共用一份）。沟通是「开着就不用管」的动作，
// 它的关键节点必须落到人真正会看的那一块屏上，否则等于没记录。
//
// 为什么要攒一下再写：一条沟通会连着产出几行（就绪/按下/结果），逐行 get+set 会把
// storage 写成串行的长队；这里按 120ms 合并，一轮批量的几十行只多花几次写入。
const PANEL_QUEUE = [];
let panelTimer = null;
function plog(text) {
  const line = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!line) return;
  PANEL_QUEUE.push(line.slice(0, LOG_TEXT_LIMIT));
  if (panelTimer) return;
  panelTimer = setTimeout(flushPanelLog, 120);
}
async function flushPanelLog() {
  panelTimer = null;
  if (!PANEL_QUEUE.length) return;
  const lines = PANEL_QUEUE.splice(0, PANEL_QUEUE.length);
  try {
    // 走同一把锁：logs 键同时被补全进度、内容脚本上报写着，
    // 不排队就会互相覆盖，出现「日志里少了几行」这种查不清的怪事
    await withLock(async () => {
      const stored = await chrome.storage.local.get(LOG_KEY);
      let list = stored[LOG_KEY];
      for (const line of lines) list = appendLog(list, line);
      await chrome.storage.local.set({ [LOG_KEY]: list });
    });
  } catch (error) {
    /* 面板日志失败不影响业务 */
  }
}
// 一轮批量收尾的那一行：三个计数是用户唯一会回头看的数字
function summaryLine(task) {
  const s = ApplyQueue.summarize(task);
  return '发出 ' + s.greeted + ' · 跳过 ' + s.skipped + ' · 失败 ' + s.failed + '（共 ' + s.total + ' 条）';
}

// AI 打分的两个模块。请求只在 SW 里发——页面不碰 key 明文，被 XSS 也读不出来。
// 必须是 classic worker 的 importScripts 顶层调用，MV3 下可用（manifest 未声明 type: module）。
// 顺序有讲究：score-queue 的 planBatch 里要用 ScoreRules 算规则分，规则模块必须先就位。
importScripts('provider.js', 'score-rules.js', 'score-ai.js', 'score-queue.js', 'apply-queue.js', 'validate-plan.js', 'collector-tab.js', 'chat-watch.js');

// 点击工具栏图标直接开侧边栏（manifest 里不再有 default_popup）
if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {
    // 旧版本 Chrome 没有这个 API，忽略
  });
}

// 数据来源优先级：详情页 > 接口 > 点击面板 > DOM 快速提取
// 详情页排在接口之前，是因为它的薪资来自 JSON-LD（纯数字），比列表接口更权威；
// 标题、公司名等也更完整。失败标记不在此表，rank 为 0，永远不会覆盖已有数据。
const SOURCE_RANK = { 'detail-page': 4, api: 3, 'click-panel': 1, dom: 0 };

// 薪资形如 "30-50K"、"35-55K·15薪"、"20-40K·13薪"；"面议" 也认作合法
const SALARY_RE = /(\d+(?:\.\d+)?)\s*[-~－]\s*(\d+(?:\.\d+)?)\s*K(?:\s*[·.．]\s*(\d+)\s*薪)?/i;

function isValidSalary(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!text) return false;
  if (text.indexOf('面议') !== -1) return true;
  return SALARY_RE.test(text);
}

// 字段级校验：校验不过的值视为"残值"，不允许覆盖已有合法值
const VALIDATORS = {
  salary: isValidSalary,
  title: (value) => typeof value === 'string' && value.trim().length >= 2 && value.trim().length <= 60,
  url: (value) => typeof value === 'string' && value.indexOf('/job_detail/') !== -1,
  location: (value) => typeof value === 'string' && value.trim().length >= 2 && value.trim().length <= 40,
  // 关键：已经拿到详情页内容的记录，不能被后续一次抓取失败退回成 failed
  detailSource: (value, previous) => {
    if (value === 'failed' && previous === 'detail-page') return false;
    return true;
  }
};

/**
 * 地点是分层字段：列表接口给「深圳·宝安·西乡」，详情页只给「深圳」。
 * 用分隔符切出的段数就是信息量；段数相同时再看包含关系（「深圳」是「深圳南山区科技园」的子串）。
 * 返回 1 表示新值更细，-1 表示新值更粗，0 表示粒度相当、交给来源优先级决定。
 */
const LOCATION_SEP = /[·•・>›\/\\|,，、;；\s]+/;
function locationDepth(value) {
  return String(value).split(LOCATION_SEP).filter(Boolean).length;
}

function compareLocation(incoming, previous) {
  const a = locationDepth(incoming);
  const b = locationDepth(previous);
  if (a !== b) return a > b ? 1 : -1;
  const next = String(incoming).replace(/\s+/g, '');
  const prev = String(previous).replace(/\s+/g, '');
  if (next === prev) return 0;
  if (prev.indexOf(next) !== -1) return -1;
  if (next.indexOf(prev) !== -1) return 1;
  return 0;
}

/**
 * 判断新值能否覆盖旧值。
 * 1. 旧值不合法 → 接受新值（哪怕新值也不合法，也不比原来更差）
 * 2. 旧值合法、新值不合法 → 拒收（-K 不能覆盖 30-50K）
 * 3. 地点特殊：粒度优先于来源优先级，粗的不能覆盖细的（深圳 ≠ 深圳·宝安·西乡）
 * 4. 其余按来源优先级，同级或更高才覆盖
 */
function shouldAccept(field, incoming, previous, incomingRank, previousRank) {
  const validator = VALIDATORS[field];
  if (!validator) return true;
  const okIncoming = validator(incoming);
  const okPrevious = validator(previous);
  if (!okPrevious) return true;
  if (!okIncoming) return false;
  if (field === 'location') {
    const compared = compareLocation(incoming, previous);
    if (compared !== 0) return compared > 0;
  }
  return incomingRank >= previousRank;
}

function parseSalary(text) {
  if (!isValidSalary(text)) return null;
  const matched = SALARY_RE.exec(text);
  if (!matched) return null;
  return {
    salaryMin: Number(matched[1]),
    salaryMax: Number(matched[2]),
    salaryMonths: matched[3] ? Number(matched[3]) : 12
  };
}

// 把薪资原文解成结构化字段，供后续匹配/排序直接用
function applySalaryStructure(job) {
  if (!job.salary) {
    job.salaryStatus = 'empty';
    return job;
  }
  if (job.salary.indexOf('面议') !== -1) {
    job.salaryStatus = 'negotiable';
    delete job.salaryMin;
    delete job.salaryMax;
    delete job.salaryMonths;
    return job;
  }
  const parsed = parseSalary(job.salary);
  if (parsed) {
    job.salaryMin = parsed.salaryMin;
    job.salaryMax = parsed.salaryMax;
    job.salaryMonths = parsed.salaryMonths;
    job.salaryStatus = 'ok';
  } else {
    job.salaryStatus = 'invalid';
    delete job.salaryMin;
    delete job.salaryMax;
    delete job.salaryMonths;
  }
  return job;
}

// 串行化读-改-写，避免并发 saveJobs 互相覆盖
let queue = Promise.resolve();
function withLock(task) {
  const run = queue.then(task, task);
  queue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function isBlank(value) {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value) && value.length === 0) return true;
  return false;
}

async function readJobs() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const jobs = Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [];
  // 读时补算结构化薪资，历史数据（没有 salaryStatus 的）也能直接被体检
  return jobs.map((job) => {
    if (!job || !job.id) return job;
    const next = applySalaryStructure({ ...job });
    // 兼容旧数据：v4 时期失败标记因来源优先级被吞，只留下 detailAttempts/detailError，
    // 这里补回 detailSource，保证导出页能看出这条是抓取失败而不是"列表摘要"
    if (!next.description && next.detailSource !== 'detail-page' && (next.detailError || next.detailAttempts)) {
      next.detailSource = 'failed';
    }
    return next;
  });
}

function rankOf(job) {
  if (!job) return 0;
  const key = job.detailSource && SOURCE_RANK[job.detailSource] !== undefined ? job.detailSource : job.source;
  return SOURCE_RANK[key] === undefined ? 0 : SOURCE_RANK[key];
}

/**
 * 合并岗位：同 id 的字段做并集，但受 shouldAccept 约束——
 * 残值（如 "-K"）永远不会覆盖已经拿到的合法值（如 "30-50K"）。
 */
// BOSS 详情页里的发布粗标签：最新 ≈ 一周内，招聘中 ≈ 超一周（精确 lastModifyTime 已被移除）
const PUBLISH_HINT_ALIAS = { new: 'new', recruiting: 'recruiting', 最新: 'new', 招聘中: 'recruiting' };
function normalizePublishHint(raw) {
  return PUBLISH_HINT_ALIAS[String(raw == null ? '' : raw).trim()] || '';
}

function mergeJobs(base, incoming) {
  const map = new Map();
  for (const job of base) {
    if (job && job.id) map.set(String(job.id), job);
  }

  let added = 0;
  for (const raw of incoming) {
    if (!raw || isBlank(raw.id)) continue;
    const id = String(raw.id).trim();
    const prev = map.get(id);
    const next = prev ? { ...prev } : {};

    const incomingRank = rankOf(raw);
    const previousRank = rankOf(prev);

    for (const [key, value] of Object.entries(raw)) {
      // id / detailSource 是身份与状态字段，不参与来源优先级比较，单独处理
      // crawlTime 是首次发现时间，一旦落库就不再被后来的采集覆盖
      // publishHint / publishHintAt 成对写，不能只被通用字段比较覆盖掉时间戳
      if (key === 'id' || key === 'detailSource' || key === 'crawlTime' || key === 'publishHint' || key === 'publishHintAt') continue;
      if (isBlank(value)) continue;
      const clean = typeof value === 'string' ? value.trim() : value;
      if (!shouldAccept(key, clean, prev ? prev[key] : undefined, incomingRank, previousRank)) continue;
      next[key] = clean;
    }

    const hint = normalizePublishHint(raw.publishHint);
    if (hint) {
      next.publishHint = hint;
      next.publishHintAt = new Date().toISOString();
    }

    // 详情页成功重抓但没解析出薪资时，别把旧的残缺值（如 "-K"）留在库里：
    // isBlank 会跳过空值，不主动清掉的话「补全」永远清不了 invalid，记录会一直算异常
    if (
      raw.detailSource === 'detail-page' &&
      isBlank(raw.salary) &&
      prev &&
      prev.salary &&
      !isValidSalary(prev.salary) &&
      prev.salary.indexOf('面议') === -1
    ) {
      delete next.salary;
      delete next.salaryMin;
      delete next.salaryMax;
      delete next.salaryMonths;
    }

    next.id = id;
    if (!next.url) next.url = `https://www.zhipin.com/job_detail/${id}.html`;
    if (raw.detailSource === 'failed') {
      // failed 的 rank 是 0，永远打不过 source:api(3)。若走通用字段比较，
      // 失败状态根本写不进去，记录会一直显示"待补"并被无限重试。
      // 只在"确实还没有正文"时才标失败，已经有 JD 的记录不该被打上失败标记。
      if (next.detailSource !== 'detail-page' && !next.description) {
        next.detailSource = 'failed';
        next.detailAttempts = (next.detailAttempts || 0) + 1;
      }
    } else if (raw.detailSource === 'detail-page') {
      next.detailSource = 'detail-page';
      // 抓到了就清账：失败计数与失败原因都不该残留，否则一条记录
      // 先失败两次、成功后又被失败一次就满 3 次被永久剔除
      delete next.detailAttempts;
      delete next.detailError;
    }
    if (!prev) {
      next.crawlTime = raw.crawlTime || new Date().toISOString();
      added += 1;
    }
    next.updateTime = new Date().toISOString();
    map.set(id, applySalaryStructure(next));
  }

  return { jobs: Array.from(map.values()), added };
}

const MAX_DETAIL_ATTEMPTS = 3;
// 终态失败：岗位已关闭/不存在，重试多少次都不会变，不该占着"待补"名额
const TERMINAL_REASONS = new Set(['closed']);

// 需要补详情的记录：没有 JD 正文，或薪资解析不出来。
// includeFailed 为 true 时连同已被熔断的记录一起返回（用于手动重试）。
function needsDetail(job, includeFailed) {
  if (!job || !job.id) return false;
  // 校验已确认下架：补不回来了，不该继续占着待补名额
  if (job.closedAt) return false;
  if (!job.description || job.salaryStatus === 'invalid') {
    if (includeFailed) return true;
    if (TERMINAL_REASONS.has(job.detailError)) return false;
    if ((job.detailAttempts || 0) >= MAX_DETAIL_ATTEMPTS) return false;
    return true;
  }
  return false;
}

function pendingTasks(jobs, limit, includeFailed) {
  const all = jobs
    .filter((job) => needsDetail(job, includeFailed))
    .sort((a, b) => String(a.crawlTime || '').localeCompare(String(b.crawlTime || '')));
  return {
    remaining: all.length,
    tasks: all.slice(0, limit).map((job) => ({ id: job.id, title: job.title || '' }))
  };
}

// ---------------- 进度与日志（侧边栏消费） ----------------

const LOG_TEXT_LIMIT = 300;

function appendLog(list, text) {
  const items = Array.isArray(list) ? list.slice() : [];
  const line = typeof text === 'string' ? text.trim() : '';
  if (line) items.push({ t: Date.now(), m: line.slice(0, LOG_TEXT_LIMIT) });
  return items.slice(-LOG_LIMIT);
}

/**
 * 内容脚本上报进度：patch 里只放变化的字段，这里做浅合并。
 * 带上一条 note 就顺手写一行日志，省一次 storage 往返。
 */
async function saveProgress(patch, note, tabId) {
  const stored = await chrome.storage.local.get([PROGRESS_KEY, LOG_KEY]);
  const previous = stored[PROGRESS_KEY] || {};
  const next = { ...previous, ...(patch || {}), updatedAt: Date.now() };
  if (tabId != null) next.tabId = tabId;
  const payload = { [PROGRESS_KEY]: next };
  if (note) payload[LOG_KEY] = appendLog(stored[LOG_KEY], note);
  await chrome.storage.local.set(payload);
  return { next, previous };
}

// 删除「已关闭且没有 JD」的终态记录。手动清理和补全结束后的自动清理共用同一套判定
async function purgeClosedJobs() {
  return withLock(async () => {
    const jobs = await readJobs();
    const keep = jobs.filter((job) => !(job && !job.description && job.detailError === 'closed'));
    const removed = jobs.length - keep.length;
    if (removed > 0) await chrome.storage.local.set({ [STORAGE_KEY]: keep });
    return { removed, total: keep.length };
  });
}

// 删除已被「校验下架」标为 closedAt 的记录（数据页「清理已下架」）
async function purgeOfflineJobs() {
  return withLock(async () => {
    const jobs = await readJobs();
    const keep = jobs.filter((job) => !(job && job.closedAt));
    const removed = jobs.length - keep.length;
    if (removed > 0) await chrome.storage.local.set({ [STORAGE_KEY]: keep });
    return { removed, total: keep.length };
  });
}

async function writeLog(text) {
  return withLock(async () => {
    const stored = await chrome.storage.local.get(LOG_KEY);
    await chrome.storage.local.set({ [LOG_KEY]: appendLog(stored[LOG_KEY], text) });
    return { success: true };
  });
}

/**
 * 补全跑完的那一刻，是「岗位已关闭」最集中的时候。
 * 设置里开了 autoPurgeClosed 就顺手清掉，并写一行日志到侧边栏控制台。
 * 注意：必须在 withLock 外面调用，否则 purgeClosedJobs 会自己等自己。
 */
async function autoPurgeIfEnabled() {
  const config = await chrome.storage.local.get('autoPurgeClosed');
  if (!config || !config.autoPurgeClosed) return;
  try {
    const result = await purgeClosedJobs();
    if (result.removed > 0) {
      await writeLog(`自动清理完成：删除 ${result.removed} 条已关闭岗位，剩余 ${result.total} 条`);
    }
  } catch (error) {
    await writeLog('自动清理失败：' + String((error && error.message) || error));
  }
}

// 把任务交给任意一个活着的 BOSS 标签页：跳过安全验证页、逐个尝试，
// 旧标签页内容脚本失联就补注入再试（细节与排序见 collector-tab.js）。
async function sendToCollector(message) {
  const stored = await chrome.storage.local.get([PROGRESS_KEY, VALIDATE_KEY]);
  const lastIds = [];
  if (stored[PROGRESS_KEY] && stored[PROGRESS_KEY].tabId != null) lastIds.push(stored[PROGRESS_KEY].tabId);
  if (stored[VALIDATE_KEY] && stored[VALIDATE_KEY].tabId != null) lastIds.push(stored[VALIDATE_KEY].tabId);
  return CollectorTab.send(chrome, message, { lastIds: lastIds });
}

/* ---------------- 聊天新消息提醒 ---------------- */
// 聊天页（content.js）扫 .friend-content 会话列表，把「未读数增加 / 预览变了」作为事件发过来；
// 这里负责去重、按配置（总开关 + 关键词）过滤、弹系统通知、维护图标角标与点击跳转。
// 为什么要存状态：MV3 的 SW 随时会被回收，角标数量、最近弹过的会话、诊断行都要落 storage，
// 下次醒来还能接着判重，options 页也能看到「上次扫到几个会话」来判断页面结构是否失效。
let chatScanChain = Promise.resolve();

function setChatBadge(text) {
  try {
    if (!chrome.action) return;
    if (chrome.action.setBadgeBackgroundColor) {
      const p1 = chrome.action.setBadgeBackgroundColor({ color: '#00b38a' });
      if (p1 && p1.catch) p1.catch(() => {});
    }
    const p2 = chrome.action.setBadgeText({ text: text || '' });
    if (p2 && p2.catch) p2.catch(() => {});
  } catch (error) {
    /* 角标失败不影响通知 */
  }
}

async function restoreChatBadge() {
  try {
    const data = await chrome.storage.local.get(ChatWatch.STATE_KEY);
    const state = data[ChatWatch.STATE_KEY];
    setChatBadge(state && state.unread ? ChatWatch.badgeText(state.unread) : '');
  } catch (error) {
    /* 读不到就不设 */
  }
}

function handleChatScan(message, sender) {
  const run = chatScanChain.then(() => doChatScan(message, sender));
  chatScanChain = run.catch(() => {});
  return run;
}

async function doChatScan(message, sender) {
  const stored = await chrome.storage.local.get([ChatWatch.CONFIG_KEY, ChatWatch.STATE_KEY, CHAT_RECENT_KEY]);
  const config = ChatWatch.normalizeConfig(stored[ChatWatch.CONFIG_KEY]);
  const prevState = stored[ChatWatch.STATE_KEY] || {};
  const now = Date.now();
  const tab = sender && sender.tab ? sender.tab : null;

  const events = Array.isArray(message.events) ? message.events : [];
  const total = Math.max(0, Number(message.total) || 0);
  const deduped = ChatWatch.acceptEvents(events, stored[CHAT_RECENT_KEY], now);
  const filtered = ChatWatch.filterEvents(deduped.accepted, config);

  let notified = 0;
  let lastNotify = prevState.lastNotify || null;
  const known = Object.assign({}, prevState.notifications || {});
  for (const id of Object.keys(known)) {
    if (!known[id] || now - (Number(known[id].at) || 0) > 3600000) delete known[id];
  }

  for (const ev of filtered) {
    const note = ChatWatch.buildNotification(ev);
    let notifyError = '';
    if (chrome.notifications && chrome.notifications.create) {
      await new Promise((resolve) => {
        try {
          chrome.notifications.create(note.id, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icon.png'),
            title: note.title,
            message: note.message,
            contextMessage: 'BOSS直聘 · 点击打开会话',
            priority: 2
          }, () => {
            if (chrome.runtime.lastError) notifyError = String(chrome.runtime.lastError.message || chrome.runtime.lastError);
            resolve();
          });
        } catch (error) {
          notifyError = String((error && error.message) || error);
          resolve();
        }
      });
    } else {
      notifyError = 'notifications API 不可用';
    }
    notified++;
    lastNotify = {
      id: note.id,
      key: ev.key,
      name: ev.name,
      company: ev.company,
      preview: ev.preview,
      title: note.title,
      message: note.message,
      tabId: tab ? tab.id : null,
      windowId: tab ? tab.windowId : null,
      at: now,
      error: notifyError
    };
    known[note.id] = { key: ev.key, name: ev.name, tabId: tab ? tab.id : null, windowId: tab ? tab.windowId : null, at: now };
  }
  const entries = Object.keys(known).map((id) => [id, known[id]]);
  if (entries.length > 30) {
    entries.sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
    for (let i = 0; i < entries.length - 30; i++) delete known[entries[i][0]];
  }

  // 角标优先跟聊天页的未读总数（含历史未读，直观）；页面没报总数但刚弹了通知（比如当前打开的会话）
  // 就往上加一条；关掉提醒时角标一并清空。页面把未读清零后下一轮自然回到 0。
  let unread;
  if (!config.enabled) unread = 0;
  else if (total > 0) unread = total;
  else if (notified > 0) unread = Math.min(99, (Number(prevState.unread) || 0) + notified);
  else unread = 0;

  const diag = {
    tabId: tab ? tab.id : null,
    windowId: tab ? tab.windowId : null,
    at: now
  };
  if (message.diag && typeof message.diag === 'object') {
    diag.path = String(message.diag.path || '');
    diag.rows = Number(message.diag.rows) || 0;
    diag.unread = Number(message.diag.unread) || 0;
    diag.sample = Array.isArray(message.diag.sample) ? message.diag.sample.slice(0, 3) : [];
  }
  const state = { unread: unread, diag: diag, lastNotify: lastNotify, notifications: known, updatedAt: now };
  await chrome.storage.local.set({ [ChatWatch.STATE_KEY]: state, [CHAT_RECENT_KEY]: deduped.recent });
  setChatBadge(ChatWatch.badgeText(unread));
  if (deduped.accepted.length > 0) {
    blog('新消息：事件 ' + deduped.accepted.length + ' 条，提醒 ' + notified + ' 条（关键词滤掉 ' +
      (deduped.accepted.length - filtered.length) + '），未读 ' + unread);
  }
  return {
    success: true,
    notified: notified,
    unread: unread,
    filteredOut: deduped.accepted.length - filtered.length
  };
}

async function sendChatTestNotification() {
  if (!chrome.notifications || !chrome.notifications.create) {
    return { success: false, error: '当前浏览器不支持系统通知' };
  }
  const id = 'bzp-chat-test-' + Date.now();
  let error = '';
  await new Promise((resolve) => {
    try {
      chrome.notifications.create(id, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icon.png'),
        title: 'BOSS 新消息 · 通知测试',
        message: '桌面通知链路正常：HR 回复时会在这里提醒你',
        contextMessage: 'BOSS直聘 · 测试通知',
        priority: 2
      }, () => {
        if (chrome.runtime.lastError) error = String(chrome.runtime.lastError.message || chrome.runtime.lastError);
        resolve();
      });
    } catch (e) {
      error = String((e && e.message) || e);
      resolve();
    }
  });
  return error ? { success: false, error: error } : { success: true, id: id };
}

/* ---------------- 批量 AI 打分队列 ---------------- */
// 为什么不用定时器：SW 30 秒空闲就被杀，setInterval 活不过一轮。
// alarms 是持久化的，浏览器重启都能触发，所以「断点续跑」不需要专门写代码——
// 醒来重新算「还差哪些」就自然接上了。

function queueSupported() {
  return !!(chrome.alarms && typeof chrome.alarms.create === 'function');
}

async function readQueueState() {
  const data = await chrome.storage.local.get([
    STORAGE_KEY, PROFILE_KEY, PROFILE_VERSION_KEY, SCORES_KEY, QUEUE_KEY
  ]);
  return {
    jobs: Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [],
    profile: data[PROFILE_KEY] || null,
    profileVersion: Number(data[PROFILE_VERSION_KEY]) || 0,
    scores: data[SCORES_KEY] && typeof data[SCORES_KEY] === 'object' ? data[SCORES_KEY] : {},
    task: ScoreQueue.normalizeTask(data[QUEUE_KEY])
  };
}

async function writeQueueTask(task) {
  await chrome.storage.local.set({ [QUEUE_KEY]: task });
}

async function stopQueueAlarm() {
  if (!queueSupported() || !chrome.alarms.clear) return;
  try { await chrome.alarms.clear(ScoreQueue.ALARM_NAME); } catch (e) { /* 已不存在 */ }
}

async function ensureQueueAlarm() {
  if (!queueSupported()) return false;
  try {
    const existing = chrome.alarms.get ? await chrome.alarms.get(ScoreQueue.ALARM_NAME) : null;
    if (!existing) {
      chrome.alarms.create(ScoreQueue.ALARM_NAME, { periodInMinutes: ScoreQueue.TICK_MS / 60000 });
    }
    return true;
  } catch (e) {
    return false;
  }
}

async function pauseQueue(reason, code) {
  const data = await chrome.storage.local.get(QUEUE_KEY);
  const task = ScoreQueue.normalizeTask(data[QUEUE_KEY]);
  task.status = 'paused';
  task.pauseReason = reason;
  task.updatedAt = Date.now();
  await writeQueueTask(task);
  await stopQueueAlarm();
  return { success: false, code: code || 'PAUSED', message: reason, task, progress: ScoreQueue.progressOf(task) };
}

/**
 * 醒来干一小批。
 * 注意这里没有任何「续跑」判断：任务状态在 storage 里，alarm 一响就接着算。
 */
async function runScoreTick() {
  const state = await readQueueState();
  if (state.task.status !== 'running') {
    await stopQueueAlarm();
    return { skipped: true, status: state.task.status };
  }
  if (!queueSupported()) {
    return pauseQueue('当前浏览器不支持定时任务（chrome.alarms 不可用）', 'NO_ALARM');
  }

  const provider = await Provider.read();
  if (!Provider.isConfigured(provider)) {
    return pauseQueue(ScoreAI.messageOf('NO_PROVIDER'), 'NO_PROVIDER');
  }
  const origin = Provider.originOf(provider.baseUrl);
  if (origin && !(await Provider.hasPermission(origin))) {
    return pauseQueue(ScoreAI.messageOf('NO_PERMISSION', origin), 'NO_PERMISSION');
  }

  const plan = ScoreQueue.planBatch(state);

  if (!plan.run) {
    // 可能是被暂停，也可能已经全部算完——两种都要落地并关掉闹钟
    await chrome.storage.local.set({ [SCORES_KEY]: plan.scores, [QUEUE_KEY]: plan.task });
    if (plan.task.status !== 'running') await stopQueueAlarm();
    return {
      success: true,
      done: plan.task.status === 'done',
      task: plan.task,
      progress: ScoreQueue.progressOf(plan.task)
    };
  }

  const result = await ScoreQueue.executeBatch(plan, (job) => ScoreAI.scoreJob(provider, state.profile, job));

  // 跑完一批要再看一眼还有没有剩的。
  // 只看 executeBatch 的返回值不够：最后一批正好把 queue 清空时，状态仍是 running，
  // 于是闹钟会一直挂着，每 30 秒醒来发现没活干——白耗电，也让用户以为任务没结束。
  const again = ScoreQueue.planBatch({
    jobs: state.jobs,
    scores: result.scores,
    profile: state.profile,
    profileVersion: state.profileVersion,
    task: result.task
  });
  const finalTask = again.task;

  await chrome.storage.local.set({ [SCORES_KEY]: again.scores, [QUEUE_KEY]: finalTask });
  if (finalTask.status !== 'running') await stopQueueAlarm();
  return { success: true, task: finalTask, progress: ScoreQueue.progressOf(finalTask) };
}

// ---- 批量沟通（B 档）：读状态、导航下一条 ----

/**
 * 关掉扩展自己开的那个标签页。
 *
 * 只接受明确属于扩展的 tabId（单条走 greetTabs 登记，批量走 task.tabId）。
 * 不按 URL 关、也不找「当前活动标签」——同在 zhipin.com 上，用户自己开的
 * 岗位页和扩展开的长得一模一样，按 URL 关迟早会关错。
 * 标签页已经不在了不算失败：Chrome 会在重开/崩溃时清掉，没必要报警。
 */
async function closeTab(tabId) {
  if (tabId === null || tabId === undefined) return false;
  try {
    await chrome.tabs.remove(tabId);
    return true;
  } catch (error) {
    return false;
  }
}

// 关页面要排在回消息之后：handle 的返回值要送回那个页面，
// 当场 remove 会把消息通道一起掐断，页面侧收到的是「消息端口已关闭」。
function closeTabSoon(tabId) {
  if (tabId === null || tabId === undefined) return;
  setTimeout(() => closeTab(tabId), 600);
}

// ---------------- 公司简介 ----------------
// v1.41 及以前这里有一段「后台开标签页读公司主页」的实现（tabs.create + 等 complete
// + 向新页面要 companyIntro + 读完关掉）。v1.42 把取数整个搬到内容脚本里做静默两跳
// （详情页 HTML → /gongsi/ 链接 → 公司主页 HTML），不再需要标签页，所以整段删除。
// 现在侧栏直接 chrome.tabs.sendMessage(tab, {action:'introFetch', jobId})。

async function readApply() {
  const data = await chrome.storage.local.get([APPLY_KEY, APPLY_LOG_KEY, GREETED_KEY, APPLY_CONFIG_KEY]);
  return {
    task: ApplyQueue.normalizeTask(data[APPLY_KEY]),
    log: data[APPLY_LOG_KEY] && typeof data[APPLY_LOG_KEY] === 'object' ? data[APPLY_LOG_KEY] : {},
    greeted: data[GREETED_KEY] && typeof data[GREETED_KEY] === 'object' ? data[GREETED_KEY] : {},
    config: Object.assign(
      { allowSameCompany: false },
      data[APPLY_CONFIG_KEY] || {}
    )
  };
}

async function writeApplyTask(task) {
  await chrome.storage.local.set({ [APPLY_KEY]: task });
  return task;
}

// 每条在详情页停留多久才点「立即沟通」。
// 真人看 JD 要几十秒；脚本秒点的话，服务端只要比对「详情页请求 → 打招呼请求」
// 的时间差就能认出来，这比前端 isTrusted 更难掩盖。所以随机，而且每条不同。
// 区间可以在 applyConfig 里改（测试把值调得很短，好让整轮跑快）。
const DWELL_MIN = 18000;
const DWELL_MAX = 45000;

function dwellFor(config) {
  const lo = Number(config && config.dwellMin);
  const hi = Number(config && config.dwellMax);
  const min = Number.isFinite(lo) && lo > 0 ? lo : DWELL_MIN;
  const max = Number.isFinite(hi) && hi > min ? hi : Math.max(min, DWELL_MAX);
  return Math.round(min + Math.random() * (max - min));
}

/**
 * 导航到下一条。
 * 顺序不能反：必须先把话术写进 greetTasks，再导航。页面 600ms 就会去找任务，
 * 先导航后写的话，这一条会白跑一次（用户看到的是一张空白详情页）。
 */
async function applyNavigate(task, options) {
  const opts = options || {};
  const t = ApplyQueue.normalizeTask(task);
  let next = ApplyQueue.nextPending(t);

  // 缺 URL 的条目不值得单独开一个页，直接记失败往下走
  while (next && !(t.items[next.id] && t.items[next.id].url)) {
    const progressed = ApplyQueue.commit(t, next.id, 'failed', 'no-url');
    Object.assign(t, progressed);
    next = ApplyQueue.nextPending(t);
  }

  if (!next) {
    t.status = 'done';
    t.updatedAt = Date.now();
    // 顺序不能反：先把 done 和空 tabId 落盘，再关页面。
    // 先关的话 onRemoved 会读到上一条写的 waiting，把已完成的任务改成「已暂停」。
    const staleTabId = t.tabId;
    t.tabId = null;
    const saved = await writeApplyTask(t);
    blog('队列跑完 · 关掉队列页 tab#' + staleTabId + ' · ' + JSON.stringify(ApplyQueue.summarize(saved)));
    closeTabSoon(staleTabId);
    return { task: saved, done: true };
  }

  const item = t.items[next.id];
  const batch = {
    taskId: t.id,
    jobId: next.id,
    index: next.index + 1,
    total: t.queue.length,
    company: item.company || '',
    title: item.title || '',
    // 这一条在详情页停多久再自动点，由页面按这个秒数倒计时。
    // 每条都重算，避免所有条目停留在同一个时长上。
    dwellMs: dwellFor((await readApply()).config)
  };
  await chrome.storage.local.set({
    greetTasks: { [next.id]: { text: item.text || '', at: Date.now(), batch: batch } }
  });

  // 复用同一个标签页逐条导航：一次开十个标签既吵闹，也更像脚本
  let moved = false;
  if (t.tabId !== null && t.tabId !== undefined) {
    try {
      // 暂停后继续，页面常常还停在这一条上：update 到相同 URL 不一定触发导航，
      // content script 就不会重跑，任务会永远卡在 waiting。相同地址直接 reload。
      const cur = await chrome.tabs.get(t.tabId);
      if (cur && cur.url === item.url) {
        await chrome.tabs.reload(t.tabId);
      } else {
        await chrome.tabs.update(t.tabId, { url: item.url, active: true });
      }
      moved = true;
    } catch (error) {
      moved = false;
    }
  }
  if (!moved) {
    const tab = await chrome.tabs.create(
      Object.assign({ url: item.url, active: true }, opts.windowId ? { windowId: opts.windowId } : {})
    );
    t.tabId = tab.id;
  }

  t.status = 'waiting';
  t.updatedAt = Date.now();
  blog('打开第 ' + batch.index + '/' + batch.total + ' 条 · ' + next.id + ' · ' + (item.company || '') +
    ' · 停留 ' + Math.round(batch.dwellMs / 1000) + 's · ' + (moved ? '复用 tab#' + t.tabId : '新开 tab#' + t.tabId));
  return { task: await writeApplyTask(t), next: next };
}

async function handle(message, sender) {
  const action = message && message.action;

  // 聊天页上报的扫描结果（会话未读变化 / 当前会话新消息）
  if (action === 'chatScan') {
    return handleChatScan(message, sender);
  }

  if (action === 'chatTestNotify') {
    return sendChatTestNotification();
  }

  if (action === 'saveJobs') {
    const incoming = Array.isArray(message.jobs) ? message.jobs : [];
    if (incoming.length === 0) {
      return { success: true, total: (await readJobs()).length, added: 0 };
    }
    return withLock(async () => {
      const base = await readJobs();
      const { jobs, added } = mergeJobs(base, incoming);
      await chrome.storage.local.set({ [STORAGE_KEY]: jobs });
      return { success: true, total: jobs.length, added };
    });
  }

  if (action === 'getJobs') {
    return { success: true, jobs: await readJobs() };
  }

  if (action === 'getStats') {
    const jobs = await readJobs();
    const withDesc = jobs.filter((job) => job.description).length;
    const badSalary = jobs.filter((job) => job.salaryStatus === 'invalid').length;
    const pendingDetail = jobs.filter((job) => needsDetail(job, false)).length;
    // 抓过但没抓到 JD 的记录（含已被熔断剔除的）
    const failedDetail = jobs.filter((job) => !job.description && (job.detailSource === 'failed' || job.detailAttempts)).length;
    // 其中岗位已关闭/不存在的终态记录，重试无意义
    const closedDetail = jobs.filter((job) => !job.description && job.detailError === 'closed').length;
    // 已抓到 JD、但被「校验下架」确认下架的记录（默认隐藏，等清理）
    const offline = jobs.filter((job) => !!job.closedAt).length;
    let updatedAt = '';
    for (const job of jobs) {
      if (job.updateTime && job.updateTime > updatedAt) updatedAt = job.updateTime;
    }
    return { success: true, total: jobs.length, withDesc, badSalary, pendingDetail, failedDetail, closedDetail, offline, updatedAt };
  }

  if (action === 'getPendingDetails') {
    const limit = Number(message.limit) > 0 ? Math.min(Number(message.limit), 500) : 50;
    const jobs = await readJobs();
    return { success: true, ...pendingTasks(jobs, limit, !!message.includeFailed) };
  }

  // 侧边栏下发补全任务：这里替它选标签页，避免"面板看着是 A 页，实际发给了 B 页"
  if (action === 'startBackfill') {
    const jobs = await readJobs();
    // 手动补全一次性下发全部待补；getPendingDetails 的 limit 只用于自动补全的每批 20 条
    const tasks = pendingTasks(jobs, Infinity, !!message.includeFailed);
    if (tasks.tasks.length === 0) {
      return { success: true, started: false, reason: tasks.remaining === 0 ? '没有待补记录，全部条目都已抓到正文' : '没有可处理的记录' };
    }

    // 同一个进度槽只能有一个任务，避免两个标签页同时跑、进度互相覆盖
    const running = (await chrome.storage.local.get(PROGRESS_KEY))[PROGRESS_KEY];
    if (running && running.status === 'running' && Date.now() - (running.updatedAt || 0) < 12000) {
      return { success: false, started: false, reason: '已有补全任务在进行中' };
    }

    const sent = await sendToCollector({ action: 'backfill', tasks: tasks.tasks });
    if (sent.error) return { success: false, started: false, reason: sent.error };
    const reply = sent.reply;
    if (!reply || !reply.started) {
      return { success: false, started: false, reason: (reply && reply.reason) || '未能启动' };
    }
    return { success: true, started: true, total: tasks.tasks.length, remaining: tasks.remaining, tabId: sent.tab.id };
  }

  // 数据页下发「校验下架」：任务规划用 ValidatePlan，和按钮上的「待查 N 条」同一套判定
  if (action === 'startValidate') {
    const jobs = await readJobs();
    const plan = ValidatePlan.buildTasks(jobs);
    if (plan.tasks.length === 0) {
      return { success: true, started: false, reason: '今天没有需要校验的记录（今天都已确认在招，或已标下架）', remaining: 0 };
    }

    const stored = await chrome.storage.local.get([PROGRESS_KEY, VALIDATE_KEY]);
    const backfill = stored[PROGRESS_KEY];
    if (backfill && backfill.status === 'running' && Date.now() - (backfill.updatedAt || 0) < 12000) {
      return { success: false, started: false, reason: '补全 JD 还在跑，等它结束再校验' };
    }
    const current = stored[VALIDATE_KEY];
    if (current && current.status === 'running' && Date.now() - (current.updatedAt || 0) < 12000) {
      return { success: false, started: false, reason: '校验任务已经在跑' };
    }

    // 先落 running 再发消息：内容脚本的第一条进度可能比 sendMessage 回执还早到
    const initial = {
      status: 'running',
      total: plan.tasks.length,
      done: 0,
      alive: 0,
      closed: 0,
      unknown: 0,
      reasons: {},
      aborted: '',
      startedAt: Date.now(),
      updatedAt: Date.now()
    };
    await chrome.storage.local.set({ [VALIDATE_KEY]: initial });

    const sent = await sendToCollector({ action: 'validate', tasks: plan.tasks });
    if (sent.error) {
      await chrome.storage.local.remove(VALIDATE_KEY);
      return { success: false, started: false, reason: sent.error };
    }
    const reply = sent.reply;
    if (!reply || !reply.started) {
      await chrome.storage.local.remove(VALIDATE_KEY);
      return { success: false, started: false, reason: (reply && reply.reason) || '未能启动' };
    }
    // 进度里的 tabId 由内容脚本第一次上报时按 sender.tab.id 记下，这里不覆盖已有进度
    return { success: true, started: true, total: plan.tasks.length, remaining: plan.remaining, tabId: sent.tab.id };
  }

  // 内容脚本上报校验进度：进度写 validateTask，同时把攒下来的结果落到 jobs
  if (action === 'validateProgress') {
    const patch = message.patch && typeof message.patch === 'object' ? message.patch : {};
    const results = Array.isArray(message.results) ? message.results : [];
    const tabId = sender && sender.tab ? sender.tab.id : undefined;
    return withLock(async () => {
      const stored = await chrome.storage.local.get([VALIDATE_KEY, STORAGE_KEY, LOG_KEY]);
      const previous = stored[VALIDATE_KEY] || {};
      const next = { ...previous, ...patch, updatedAt: Date.now() };
      if (tabId != null && patch.startedAt) next.tabId = tabId;

      let jobs = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
      let touched = 0;
      if (results.length) {
        const byId = new Map();
        for (const item of results) {
          if (item && item.id && (item.state === 'alive' || item.state === 'closed')) {
            byId.set(String(item.id), item);
          }
        }
        if (byId.size) {
          jobs = jobs.map((job) => {
            if (!job || !job.id) return job;
            const hit = byId.get(String(job.id));
            if (!hit) return job;
            const copy = { ...job };
            if (hit.state === 'closed') {
              copy.closedAt = Number(hit.at) || Date.now();
              copy.closedReason = hit.reason || 'closed';
            } else {
              // 复查又在招了（之前可能误判/重新上架）：清掉下架标记
              copy.aliveAt = Number(hit.at) || Date.now();
              delete copy.closedAt;
              delete copy.closedReason;
              // 详情页如果带出 jobStatusDesc，顺手更新发布粗标签
              const hint = normalizePublishHint(hit.hint);
              if (hint) {
                copy.publishHint = hint;
                copy.publishHintAt = new Date().toISOString();
              }
            }
            touched += 1;
            return copy;
          });
        }
      }

      const payload = { [VALIDATE_KEY]: next };
      if (touched) payload[STORAGE_KEY] = jobs;
      if (message.note) payload[LOG_KEY] = appendLog(stored[LOG_KEY], message.note);
      await chrome.storage.local.set(payload);
      return { success: true, touched };
    });
  }

  // 内容脚本上报进度（每条一次），带 note 时同时写日志
  if (action === 'progress') {
    const tabId = sender && sender.tab ? sender.tab.id : undefined;
    const { next, previous } = await withLock(() => saveProgress(message.patch, message.note, tabId));
    // 只有「running → done」这一次跳变才触发，避免收尾消息重复清理
    if (next.status === 'done' && previous.status !== 'done') {
      await autoPurgeIfEnabled();
    }
    return { success: true };
  }

  if (action === 'log') {
    return withLock(async () => {
      const stored = await chrome.storage.local.get(LOG_KEY);
      await chrome.storage.local.set({ [LOG_KEY]: appendLog(stored[LOG_KEY], message.text) });
      return { success: true };
    });
  }

  if (action === 'clearLogs') {
    return withLock(async () => {
      await chrome.storage.local.set({ [LOG_KEY]: [] });
      return { success: true };
    });
  }

  // 页面被刷新/关闭后进度会停在 running，这里允许手动收掉
  if (action === 'resetProgress') {
    return withLock(async () => {
      const stored = await chrome.storage.local.get(PROGRESS_KEY);
      const previous = stored[PROGRESS_KEY] || {};
      await chrome.storage.local.set({
        [PROGRESS_KEY]: { tabId: previous.tabId, total: 0, done: 0, failed: 0, status: 'idle', updatedAt: Date.now() }
      });
      return { success: true };
    });
  }

  // 把失败记录重新放回待补队列：清掉失败计数与失败标记
  if (action === 'resetFailed') {
    return withLock(async () => {
      const jobs = await readJobs();
      let reset = 0;
      const next = jobs.map((job) => {
        if (!job || !job.id || job.description) return job;
        if (job.detailSource !== 'failed' && !job.detailAttempts) return job;
        const copy = { ...job };
        delete copy.detailAttempts;
        delete copy.detailError;
        if (copy.detailSource === 'failed') delete copy.detailSource;
        reset += 1;
        return copy;
      });
      if (reset > 0) await chrome.storage.local.set({ [STORAGE_KEY]: next });
      return { success: true, reset, total: next.length };
    });
  }

  // 删除"岗位已关闭/不存在"的终态记录：这类岗位补不到 JD，留着只会占列表
  if (action === 'purgeClosed') {
    try {
      return { success: true, ...(await purgeClosedJobs()) };
    } catch (error) {
      return { success: false, error: String((error && error.message) || error) };
    }
  }

  // 删除「校验下架」标记为 closedAt 的记录（数据页「清理已下架」）
  if (action === 'purgeOffline') {
    try {
      return { success: true, ...(await purgeOfflineJobs()) };
    } catch (error) {
      return { success: false, error: String((error && error.message) || error) };
    }
  }

  // 单条/批量删除：数据页每行的「删除」按钮
  if (action === 'deleteJobs') {
    const ids = Array.isArray(message.ids) ? message.ids.map(String) : [];
    if (ids.length === 0) return { success: true, removed: 0, total: (await readJobs()).length };
    return withLock(async () => {
      // 单条删除与批量删除走同一套：岗位删掉后，对应的评分与收藏也一并清掉，不留孤儿记录。
      // greeted 不删：那是「已经联系过这家/这个岗位」的事实，重新采集回同一岗位还要靠它避免二次骚扰。
      const stored = await chrome.storage.local.get([STORAGE_KEY, SCORES_KEY, 'favorites']);
      const jobs = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
      const drop = new Set(ids);
      const keep = jobs.filter((job) => !(job && drop.has(String(job.id))));
      const removed = jobs.length - keep.length;
      if (removed > 0) {
        const payload = { [STORAGE_KEY]: keep };
        const scores = stored[SCORES_KEY] && typeof stored[SCORES_KEY] === 'object' ? Object.assign({}, stored[SCORES_KEY]) : null;
        if (scores) {
          let touched = false;
          for (const id of drop) {
            if (Object.prototype.hasOwnProperty.call(scores, id)) {
              delete scores[id];
              touched = true;
            }
          }
          if (touched) payload[SCORES_KEY] = scores;
        }
        const favs = stored.favorites && typeof stored.favorites === 'object' ? Object.assign({}, stored.favorites) : null;
        if (favs) {
          let touched = false;
          for (const id of drop) {
            if (Object.prototype.hasOwnProperty.call(favs, id)) {
              delete favs[id];
              touched = true;
            }
          }
          if (touched) payload.favorites = favs;
        }
        await chrome.storage.local.set(payload);
      }
      return { success: true, removed, total: keep.length };
    });
  }

  // 薪资体检里手动修正/清除残缺薪资：只改 salary，结构化字段重新算
  if (action === 'fixSalary') {
    const id = String(message.id || '').trim();
    if (!id) return { success: false, reason: '缺少岗位 ID' };
    const salary = String(message.salary == null ? '' : message.salary).trim();
    if (salary && salary.indexOf('面议') === -1 && !isValidSalary(salary)) {
      return {
        success: false,
        reason: '薪资格式不对：请填如 20-30K、15-25K·14薪 或 面议；留空保存则清除这条异常薪资'
      };
    }
    return withLock(async () => {
      const jobs = await readJobs();
      const index = jobs.findIndex((job) => job && String(job.id) === id);
      if (index < 0) return { success: false, reason: '记录已不存在，刷新后再试' };
      const next = { ...jobs[index] };
      if (salary) next.salary = salary;
      else delete next.salary;
      const fixed = applySalaryStructure(next);
      jobs[index] = fixed;
      await chrome.storage.local.set({ [STORAGE_KEY]: jobs });
      return { success: true, job: fixed, status: fixed.salaryStatus, total: jobs.length };
    });
  }

  // 竞争力分析抓到的结果写回岗位记录（职位、排名、各维度百分比）
  if (action === 'setCompetitive') {
    const id = String(message.id || '').trim();
    const data = message.competitive && typeof message.competitive === 'object' ? message.competitive : null;
    if (!id || !data) return { success: false, reason: '缺少岗位 ID 或分析结果' };
    return withLock(async () => {
      const jobs = await readJobs();
      const index = jobs.findIndex((job) => job && String(job.id) === id);
      if (index < 0) return { success: false, reason: '记录不存在（可能已清理），结果未保存' };
      const next = { ...jobs[index], competitive: data };
      jobs[index] = next;
      await chrome.storage.local.set({ [STORAGE_KEY]: jobs });
      return { success: true, job: next, total: jobs.length };
    });
  }

  if (action === 'clearJobs') {
    return withLock(async () => {
      await chrome.storage.local.remove(STORAGE_KEY);
      return { success: true, total: 0 };
    });
  }

  // ---- AI 精判（BYOK） ----
  // key 只在这里被读到。页面通过消息拿结果，永远拿不到明文。

  if (action === 'providerTest') {
    const provider = await Provider.read();
    if (!provider.apiKey || !provider.baseUrl) {
      return { success: false, code: 'NO_PROVIDER', message: ScoreAI.messageOf('NO_PROVIDER') };
    }
    const origin = Provider.originOf(provider.baseUrl);
    if (origin && !(await Provider.hasPermission(origin))) {
      return { success: false, code: 'NO_PERMISSION', message: ScoreAI.messageOf('NO_PERMISSION', origin) };
    }
    const result = await ScoreAI.ping(provider);
    const lastTest = {
      ok: !!result.ok,
      at: Date.now(),
      latencyMs: result.latencyMs || 0,
      model: result.model || provider.model,
      code: result.ok ? '' : result.code
    };
    await chrome.storage.local.set({ [PROVIDER_KEY]: Object.assign({}, provider, { lastTest }) });
    if (result.ok) {
      return { success: true, latencyMs: lastTest.latencyMs, model: lastTest.model, lastTest };
    }
    return { success: false, code: result.code, message: result.message, lastTest };
  }

  if (action === 'aiScore') {
    const job = message.job;
    const profile = message.profile;
    if (!job || job.id == null) {
      return { success: false, code: 'BAD_REQUEST', message: '缺少岗位数据' };
    }
    if (!profile || !(profile.titles || []).length) {
      return { success: false, code: 'NO_PROFILE', message: ScoreAI.messageOf('NO_PROFILE') };
    }
    const provider = await Provider.read();
    if (!Provider.isConfigured(provider)) {
      return { success: false, code: 'NO_PROVIDER', message: ScoreAI.messageOf('NO_PROVIDER') };
    }
    // 权限不足时不在 SW 里申请——request 必须在用户手势中，只能由页面负责
    const origin = Provider.originOf(provider.baseUrl);
    if (origin && !(await Provider.hasPermission(origin))) {
      return { success: false, code: 'NO_PERMISSION', message: ScoreAI.messageOf('NO_PERMISSION', origin) };
    }
    const result = await ScoreAI.scoreJob(provider, profile, job);
    if (!result.ok) {
      return { success: false, code: result.code, message: result.message, latencyMs: result.latencyMs || 0 };
    }
    return {
      success: true,
      ai: result.ai,
      latencyMs: result.latencyMs || 0,
      model: result.model || provider.model,
      usage: result.usage || null
    };
  }

  if (action === 'scoreQueueStatus') {
    const state = await readQueueState();
    return {
      success: true,
      supported: queueSupported(),
      task: state.task,
      progress: ScoreQueue.progressOf(state.task)
    };
  }

  if (action === 'scoreQueueStart' || action === 'scoreQueueResume') {
    const state = await readQueueState();
    if (state.task.status === 'running') {
      // 重复点「开始」不该另起一份任务，直接回当前进度
      return { success: true, alreadyRunning: true, task: state.task, progress: ScoreQueue.progressOf(state.task) };
    }
    if (!state.profile || !(state.profile.titles || []).length) {
      return { success: false, code: 'NO_PROFILE', message: ScoreAI.messageOf('NO_PROFILE') };
    }
    const provider = await Provider.read();
    if (!Provider.isConfigured(provider)) {
      return { success: false, code: 'NO_PROVIDER', message: ScoreAI.messageOf('NO_PROVIDER') };
    }
    const origin = Provider.originOf(provider.baseUrl);
    if (origin && !(await Provider.hasPermission(origin))) {
      return { success: false, code: 'NO_PERMISSION', message: ScoreAI.messageOf('NO_PERMISSION', origin) };
    }
    if (!queueSupported()) {
      return { success: false, code: 'NO_ALARM', message: '当前浏览器不支持定时任务，批量打分不可用' };
    }

    // 继续（paused → running）要保留已有计数，否则进度会从 0 重来；
    // 新开任务才清空统计并采用调用方给的范围/名单。
    const resuming = action === 'scoreQueueResume' && state.task.status === 'paused';
    let task = ScoreQueue.normalizeTask(state.task);
    if (!resuming) {
      // 勾了哪几条就只打哪几条：名单为空才退回按 scope 扫全库
      const pickedIds = Array.isArray(message.ids) ? message.ids : [];
      task.done = 0;
      task.failed = 0;
      task.skipped = 0;
      task.total = 0;
      task.ids = pickedIds;
      task.scope = pickedIds.length ? 'picked' : (message.scope === 'all' ? 'all' : 'good');
      task.minRule = Number(message.minRule) || ScoreQueue.MIN_RULE_SCORE;
      task.startedAt = Date.now();
      // 交给 normalizeTask 去重/转字符串/截断，写回 storage 的永远是干净名单
      task = ScoreQueue.normalizeTask(task);
    }
    task.status = 'running';
    task.pauseReason = '';
    task.lastError = '';
    task.consecutiveFailures = 0;
    task.finishedAt = 0;
    task.updatedAt = Date.now();

    await writeQueueTask(task);
    await ensureQueueAlarm();
    // 立刻跑一批：用户点了按钮就该看到进度动，而不是等 30 秒
    const first = await runScoreTick();
    if (first && first.success === false) return first;
    return Object.assign({ success: true, started: true }, first || {}, { task: (first && first.task) || task });
  }

  if (action === 'scoreQueuePause') {
    const data = await chrome.storage.local.get(QUEUE_KEY);
    const task = ScoreQueue.normalizeTask(data[QUEUE_KEY]);
    if (task.status !== 'running') return { success: true, task, progress: ScoreQueue.progressOf(task) };
    task.status = 'paused';
    task.pauseReason = '手动暂停';
    task.updatedAt = Date.now();
    await writeQueueTask(task);
    await stopQueueAlarm();
    return { success: true, task, progress: ScoreQueue.progressOf(task) };
  }

  if (action === 'scoreQueueReset') {
    await stopQueueAlarm();
    const task = ScoreQueue.emptyTask();
    await writeQueueTask(task);
    return { success: true, task, progress: ScoreQueue.progressOf(task) };
  }

  // ---- 批量沟通 ----

  if (action === 'applyStatus') {
    const state = await readApply();
    return {
      success: true,
      task: state.task,
      summary: ApplyQueue.summarize(state.task),
      config: state.config
    };
  }

  // 不再有每日数量上限：只保留「同公司当天是否去重」这一项开关
  if (action === 'applySetConfig') {
    const next = { allowSameCompany: !!message.allowSameCompany };
    await chrome.storage.local.set({ [APPLY_CONFIG_KEY]: next });
    return { success: true, config: next };
  }

  // 确认面板要先看到"哪几条会被自动跳过"，所以在事件里就把队列算好给页面
  if (action === 'applyPreview') {
    const state = await readApply();
    const all = await readJobs();
    const built = ApplyQueue.buildQueue(all, {
      ids: Array.isArray(message.ids) ? message.ids : null,
      greeted: state.greeted,
      logDay: state.log[ApplyQueue.todayKey()] || {},
      allowSameCompany: state.config.allowSameCompany
    });
    const byId = all.reduce((acc, job) => {
      acc[String(job.id)] = job;
      return acc;
    }, {});
    return {
      success: true,
      queue: built.queue.map((id) => {
        const job = byId[id] || {};
        return { id: id, title: job.title || '', company: job.company || '', url: job.url || '' };
      }),
      skipped: built.skipped,
      config: state.config,
      running: state.task.status === 'waiting' || state.task.status === 'running'
    };
  }

  if (action === 'applyStart') {
    const items = (Array.isArray(message.items) ? message.items : [])
      .filter((item) => item && item.id && item.url)
      .map((item) => ({
        id: String(item.id),
        url: String(item.url),
        company: String(item.company || ''),
        title: String(item.title || ''),
        text: String(item.text || '')
      }));
    if (items.length === 0) return { success: false, reason: '没有可处理的岗位' };

    const state = await readApply();
    if (state.task.status === 'waiting' || state.task.status === 'running') {
      return { success: false, reason: '已有批量沟通在进行中，先去数据页结束它', task: state.task };
    }

    // 补全 JD 与批量沟通会抢同一个标签页，而且两者都是高危动作（补全是带 cookie
    // 高速直连详情页）。同时跑等于风险叠加，这里直接拦住，不做「自动帮你停」这种越权操作。
    const backfill = (await chrome.storage.local.get(PROGRESS_KEY))[PROGRESS_KEY];
    if (backfill && backfill.status === 'running') {
      return {
        success: false,
        reason: `补全 JD 还在跑（${backfill.done || 0}/${backfill.total || 0}），先停掉它再开始批量沟通`
      };
    }
    const task = ApplyQueue.normalizeTask({
      id: 'ap_' + Date.now(),
      status: 'waiting',
      tabId: null,
      queue: items.map((item) => item.id),
      cursor: 0,
      result: {},
      items: items.reduce((acc, item) => {
        acc[item.id] = item;
        return acc;
      }, {}),
      counters: { greeted: 0, skipped: 0, failed: 0 },
      startedAt: Date.now(),
      updatedAt: Date.now()
    });

    blog('批量开始 · ' + items.length + ' 条 · 停留区间 ' +
      Math.round((state.config.dwellMin || 0) / 1000) + '–' + Math.round((state.config.dwellMax || 0) / 1000) + 's');
    plog('批量 · 开始 · ' + items.length + ' 条 · 每条停留 ' +
      Math.round((state.config.dwellMin || 0) / 1000) + '–' + Math.round((state.config.dwellMax || 0) / 1000) + ' 秒');
    const nav = await applyNavigate(task, { windowId: message.windowId });
    return Object.assign({ success: true, started: true, summary: ApplyQueue.summarize(nav.task) }, nav);
  }

  if (action === 'applyResume') {
    const state = await readApply();
    if (state.task.status !== 'paused') return { success: true, task: state.task, summary: ApplyQueue.summarize(state.task) };
    blog('从暂停恢复 · 游标 ' + state.task.cursor + '/' + state.task.queue.length);
    plog('批量 · 继续 · 从第 ' + (state.task.cursor + 1) + ' 条接着发');
    if (ApplyQueue.isFinished(state.task)) {
      const done = state.task;
      done.status = 'done';
      const staleTabId = done.tabId;
      done.tabId = null;
      const saved = await writeApplyTask(done);
      closeTabSoon(staleTabId);
      plog('批量 · 结束 · ' + summaryLine(saved));
      return { success: true, task: saved, summary: ApplyQueue.summarize(saved) };
    }
    const nav = await applyNavigate(state.task, { windowId: message.windowId });
    return Object.assign({ success: true, summary: ApplyQueue.summarize(nav.task) }, nav);
  }

  if (action === 'applyPause') {
    const state = await readApply();
    const task = state.task;
    if (task.status === 'waiting' || task.status === 'running') {
      task.status = 'paused';
      task.pauseReason = '手动暂停';
      task.updatedAt = Date.now();
      await writeApplyTask(task);
      blog('数据页点了暂停');
      plog('批量 · 暂停 · 停在第 ' + (task.cursor + 1) + '/' + task.queue.length + ' 条，回数据页可继续');
    }
    return { success: true, task: task, summary: ApplyQueue.summarize(task) };
  }

  if (action === 'applyDismiss') {
    // 已完成的任务点「关闭」：清成 idle 让面板收起，保留 greeted / applyLog 记录
    const state = await readApply();
    if (state.task.status !== 'done') {
      return { success: true, task: state.task, summary: ApplyQueue.summarize(state.task) };
    }
    const staleTabId = state.task.tabId;
    const task = ApplyQueue.normalizeTask({});
    await writeApplyTask(task);
    closeTabSoon(staleTabId);
    return { success: true, task: task, summary: ApplyQueue.summarize(task) };
  }

  if (action === 'applyReset') {
    // 放弃本轮：队列页也没必要留着，否则会一直停在某个详情页上没人管
    const state = await readApply();
    const staleTabId = state.task.tabId;
    const task = ApplyQueue.normalizeTask({});
    blog('放弃本轮 · 队列已清空 · 关队列页 tab#' + staleTabId);
    plog('批量 · 已放弃 · 队列清空，没发出去的不作数');
    await writeApplyTask(task);
    closeTabSoon(staleTabId);
    return { success: true, task: task, summary: ApplyQueue.summarize(task) };
  }

  // 内容脚本回报一条结果：推进游标，决定是下一条还是停下
  // 单条打招呼确认发出。数据页原来在「打开页面」时就写 greeted，
  // 那条根本没发出去也会显示成已联系，去重形同失效——改成由页面回报真实结果。
  if (action === 'greetDone') {
    const jobId = String(message.jobId || '');
    if (!jobId) return { success: false, reason: '缺少岗位 ID' };
    const stored = await chrome.storage.local.get(GREETED_KEY);
    const greeted = Object.assign({}, stored[GREETED_KEY] || {});
    greeted[jobId] = { at: Date.now() };
    // unverified：点了「立即沟通」但没抓到 BOSS 的确认弹窗。仍然算已联系（避免重复打扰），
    // 但要标出来让人自己去看一眼，不能和确认过的那批混在一起。
    if (message.unverified) greeted[jobId].unverified = true;
    if (message.sent) greeted[jobId].sent = String(message.sent).slice(0, 200);
    await chrome.storage.local.set({ [GREETED_KEY]: greeted });
    blog('单条已记账 · ' + jobId + (message.unverified ? ' · 待确认(标黄)' : ' · 已确认(标绿)') +
      ' · 累计 ' + Object.keys(greeted).length + ' 条');

    // 单条：这个页面是数据页开的，发完就收工。
    // 判定依据只有 greetTabs 里的登记——用户自己开着岗位页再看一眼时，
    // 那条 tabId 不在表里，不会被顺手关掉。
    const tabId = sender && sender.tab ? sender.tab.id : null;
    if (tabId !== null && tabId !== undefined) {
      const owned = (await chrome.storage.local.get(GREET_TABS_KEY))[GREET_TABS_KEY];
      const tabs = owned && typeof owned === 'object' ? Object.assign({}, owned) : {};
      if (tabs[tabId]) {
        delete tabs[tabId];
        await chrome.storage.local.set({ [GREET_TABS_KEY]: tabs });
        // 「待确认」「预设语不一致」这类结论要人读一眼，多留几秒再收页面
        const delay = message.hold ? HOLD_DELAY : CLOSE_DELAY;
        blog('关掉本条岗位页 tab#' + tabId + ' · ' + delay + 'ms 后' + (message.hold ? '（结论要人看一眼）' : ''));
        setTimeout(() => closeTab(tabId), delay);
      } else {
        blog('tab#' + tabId + ' 不在 greetTabs 登记里，不关（可能是你自己开的页）');
      }
    }
    return { success: true };
  }

  if (action === 'greetResult') {
    const state = await readApply();
    let task = state.task;
    if (!task.id || task.status === 'done' || task.status === 'idle') {
      return { success: false, reason: '任务已结束' };
    }
    if (message.taskId && task.id !== message.taskId) {
      return { success: false, reason: '任务已更换' };
    }

    const jobId = String(message.jobId || '');
    const status = String(message.status || '');
    blog('批量结果 · ' + jobId + ' → ' + status + (message.reason ? '/' + message.reason : '') +
      (message.sent ? ' · 「' + String(message.sent).slice(0, 30) + '」' : ''));

    if (status === 'paused') {
      task.status = 'paused';
      task.pauseReason = '手动暂停';
      task.updatedAt = Date.now();
      return { success: true, task: await writeApplyTask(task), summary: ApplyQueue.summarize(task) };
    }
    if (status === 'stopped') {
      task.status = 'done';
      task.note = '手动结束';
      task.updatedAt = Date.now();
      const staleTabId = task.tabId;
      task.tabId = null;
      const saved = await writeApplyTask(task);
      closeTabSoon(staleTabId);
      return { success: true, task: saved, summary: ApplyQueue.summarize(saved) };
    }

    task = ApplyQueue.commit(task, jobId, status, message.reason, message.sent);

    if (status === 'greeted') {
      const item = task.items[jobId] || {};
      const greeted = Object.assign({}, state.greeted);
      greeted[jobId] = { at: Date.now() };
      const log = ApplyQueue.recordGreet(state.log, item.company || '');
      await chrome.storage.local.set({ [GREETED_KEY]: greeted, [APPLY_LOG_KEY]: log });
    }

    if (ApplyQueue.consecutiveFailed(task, 3)) {
      task.status = 'paused';
      task.pauseReason = '连续 3 条没找到沟通按钮，BOSS 页面可能已改版';
      bwarn('连续 3 条失败（no-button）→ 熔断暂停，先确认页面结构');
      plog('批量 · 熔断暂停 · 连续 3 条没找到「立即沟通」按钮，页面可能改版，先别继续');
      task.updatedAt = Date.now();
      return { success: true, task: await writeApplyTask(task), summary: ApplyQueue.summarize(task), paused: true };
    }

    if (ApplyQueue.isFinished(task)) {
      task.status = 'done';
      task.updatedAt = Date.now();
      // 最后一条处理完就把队列页关掉，别留一个停在详情页的孤儿标签。
      // 同样先落盘再关：让 onRemoved 看到一个没有 tabId 的已完成任务。
      const staleTabId = task.tabId;
      task.tabId = null;
      const saved = await writeApplyTask(task);
      closeTabSoon(staleTabId);
      plog('批量 · 结束 · ' + summaryLine(saved));
      return { success: true, task: saved, summary: ApplyQueue.summarize(saved), done: true };
    }

    // 留 1.2 秒让用户看一眼刚才的结果再翻页，节奏也更接近真人
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const nav = await applyNavigate(task);
    return Object.assign({ success: true, summary: ApplyQueue.summarize(nav.task) }, nav);
  }

  return { success: false, error: `未知操作: ${action}` };
}

// 批量沟通的标签页被关掉：任务会一直停在 waiting，这里改成 paused，
// 数据页据此给出「继续 / 放弃」的恢复入口。
if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    chrome.storage.local
      .get(APPLY_KEY)
      .then((data) => {
        const task = ApplyQueue.normalizeTask(data[APPLY_KEY]);
        if (task.tabId !== tabId) return null;
        if (task.status !== 'waiting' && task.status !== 'running') return null;
        task.status = 'paused';
        task.pauseReason = '标签页已关闭';
        task.updatedAt = Date.now();
        plog('批量 · 已暂停 · 队列页被关掉了，回数据页点继续能接着发');
        return chrome.storage.local.set({ [APPLY_KEY]: task });
      })
      .catch(() => {
        // 读失败无所谓，用户下次打开数据页会看到原状态
      });
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handle(message, sender)
    .then(sendResponse)
    .catch((error) => sendResponse({ success: false, error: String((error && error.message) || error) }));
  return true;
});

// 点系统通知：把聊天页切回前台并点开对应会话（content.js 的 chatOpen）。
// 通知 id 形如 bzp-chat-<hash>；映射存在 state.notifications 里，SW 重启也不丢。
if (chrome.notifications && chrome.notifications.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    if (!notificationId || notificationId.indexOf('bzp-chat-') !== 0) return;
    try {
      chrome.notifications.clear(notificationId, () => { void chrome.runtime.lastError; });
    } catch (error) { /* 清除失败不影响跳转 */ }
    if (notificationId.indexOf('bzp-chat-test-') === 0) return;
    chatScanChain = chatScanChain.then(async () => {
      const data = await chrome.storage.local.get(ChatWatch.STATE_KEY);
      const state = data[ChatWatch.STATE_KEY] || {};
      const target = (state.notifications && state.notifications[notificationId]) ||
        (state.lastNotify && state.lastNotify.id === notificationId ? state.lastNotify : null);
      if (!target || target.tabId == null) {
        setChatBadge('');
        return;
      }
      try {
        await chrome.tabs.update(target.tabId, { active: true });
        if (target.windowId != null && chrome.windows && chrome.windows.update) {
          await chrome.windows.update(target.windowId, { focused: true });
        }
      } catch (error) {
        // 聊天页标签已经被关掉：清角标，避免挂着一个打不开的数字
        setChatBadge('');
        return;
      }
      try {
        await chrome.tabs.sendMessage(target.tabId, { action: 'chatOpen', key: target.key || '', name: target.name || '' });
      } catch (error) {
        /* 内容脚本不在（扩展刚重载过）：切过去就够了 */
      }
    }).catch(() => { /* 点击处理失败不冒泡 */ });
  });
}

// Service Worker 每次冷启动都重新挂一次，确保"点图标开侧边栏"在重启后依然生效
chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
  restoreQueueAlarm();
  restoreChatBadge();
});

chrome.runtime.onStartup.addListener(() => {
  restoreQueueAlarm();
  restoreChatBadge();
});

/**
 * 闹钟补挂。
 * 扩展更新、重载、浏览器重启都可能让 alarm 消失，但任务状态还在 storage 里。
 * 这里只补闹钟，不重置任务——不清 status、不动计数，所以中断点还在原处。
 */
async function restoreQueueAlarm() {
  if (!queueSupported()) return;
  try {
    const data = await chrome.storage.local.get(QUEUE_KEY);
    const task = ScoreQueue.normalizeTask(data[QUEUE_KEY]);
    if (task.status === 'running') await ensureQueueAlarm();
  } catch (e) { /* 读不到就算了，用户点「开始」时会重建 */ }
}

// 闹钟响了就干一小批。监听器必须在顶层同步注册，
// SW 被唤醒时会重新执行整个脚本，注册晚了就赶不上这次事件。
if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === ScoreQueue.ALARM_NAME) {
      runScoreTick().catch(() => { /* 单次失败不该让 SW 抛未捕获异常 */ });
    }
  });
}
