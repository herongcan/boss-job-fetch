// 隔离世界脚本 - 采集引擎 v5
// 职责：1) 中转 interceptor.js 的接口数据；2) 按 jobId 补全 JD 正文。

(function () {
  'use strict';

  const CHANNEL = '__bzpCollector';
  const MAX_SEEN = 5000;

  // 节奏控制：比 v4 更慢，避免触发频控
  const DELAY_MIN = 700;
  const DELAY_MAX = 1500;
  const COOLDOWN_EVERY = 10;   // 每处理 N 条休息一次
  const COOLDOWN_MIN = 5000;
  const COOLDOWN_MAX = 9000;
  const IFRAME_TIMEOUT = 12000;

  // 连续出现这类失败说明环境被拦，继续跑只会把重试次数烧光
  const BREAKER_THRESHOLD = 3;
  // 环境类失败不消耗重试次数（不是岗位本身的问题）。
  // empty（页面能打开但没有 JD）不在此列：多半是模板变了，重试也没用，需计数熔断。
  const ENV_REASONS = new Set(['security', 'login', 'rate-limit', 'network', 'iframe-timeout', 'short']);

  const seen = new Set();
  const state = {
    running: false,
    total: 0,
    done: 0,
    failed: 0,
    reasons: {},
    aborted: '',
    viaIframe: 0,
    startedAt: 0,
    lastId: ''
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function send(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          void chrome.runtime.lastError;
          resolve(response || null);
        });
      } catch (error) {
        resolve(null);
      }
    });
  }

  // 失败原因的中文文案：进度日志要给人看，不留在面板里再翻译一遍
  const REASON_TEXT = {
    security: '被安全验证拦截',
    'rate-limit': '请求过快被限流',
    login: '需要登录',
    closed: '岗位已关闭或下架',
    empty: '页面里找不到 JD 正文',
    short: '返回内容为空',
    network: '网络异常',
    'iframe-timeout': '详情页加载超时'
  };
  const reasonLabel = (code) => REASON_TEXT[code] || code;

  /**
   * 进度与日志都交给后台落 storage：侧边栏（含切标签页、关面板）读的就是这份，
   * 不依赖某个标签页的上下文活着。
   */
  function reportProgress(patch, note) {
    try {
      chrome.runtime.sendMessage({ action: 'progress', patch: patch, note: note || '' }, () => {
        void chrome.runtime.lastError;
      });
    } catch (error) {
      // 后台暂时不可用不影响采集
    }
  }

  function forward(jobs, source) {
    if (!Array.isArray(jobs) || jobs.length === 0) return;

    const fresh = [];
    for (const job of jobs) {
      if (!job || !job.id) continue;
      const id = String(job.id);
      // 接口自动采集做本页去重；详情补全与手动提取始终放行（可能要更新已有记录）
      if (source !== 'manual' && seen.has(id)) continue;
      seen.add(id);
      fresh.push(job);
    }
    if (seen.size > MAX_SEEN) seen.clear();
    if (fresh.length === 0) return;

    try {
      chrome.runtime.sendMessage({ action: 'saveJobs', jobs: fresh }, () => {
        void chrome.runtime.lastError;
      });
    } catch (error) {
      // ignore
    }
  }

  window.addEventListener('message', function (event) {
    // 不用 event.source !== window 做校验：隔离世界里的 window 与 event.source 不是同一包装对象，
    // 那样写会把本扩展自己的消息全部过滤掉。只认通道标识即可。
    const data = event.data;
    if (!data || data[CHANNEL] !== true || data.type !== 'jobs') return;
    if (event.origin && event.origin !== location.origin) return;
    forward(data.jobs, data.source || 'auto');
  });

  // ---------------- 详情页解析 ----------------

  const DETAIL_URL = (id) => 'https://www.zhipin.com/job_detail/' + id + '.html';

  const JD_SELECTORS = [
    '.job-sec-text',
    '.job-detail-section .text',
    '.job-detail .text',
    '.detail-content .text',
    '[class*="job-sec"]'
  ];
  const JD_SELECTOR_QUERY = JD_SELECTORS.join(',');

  const SALARY_OK = /^\d+(?:\.\d+)?\s*[-~－]\s*\d+(?:\.\d+)?\s*K/i;

  function pickText(root, selectors) {
    for (const selector of selectors) {
      const el = root.querySelector(selector);
      const value = el && el.textContent ? el.textContent.trim() : '';
      if (value) return value;
    }
    return '';
  }

  // 地点候选可能有多个：.text-city 常只有城市，工作地址区块才带区/街道。
  // 取「层级最深」的那个，别让只有城市的候选顶掉更细的值。
  const LOCATION_SELECTORS = ['.job-banner .text-city', '.job-primary .job-area', '.job-area', '.location-address'];
  const LOCATION_SEP = /[·•・>›\/\\|,，、;；\s]+/;
  const LOCATION_NOISE = /查看|导航|地图|更多|收藏|举报/;

  function pickLocation(root) {
    let best = '';
    let bestDepth = 0;
    for (const selector of LOCATION_SELECTORS) {
      const el = root.querySelector(selector);
      const value = el && el.textContent ? el.textContent.replace(/\s+/g, ' ').trim() : '';
      if (!value || value.length > 40 || LOCATION_NOISE.test(value)) continue;
      const depth = value.split(LOCATION_SEP).filter(Boolean).length;
      if (depth > bestDepth) {
        best = value;
        bestDepth = depth;
      }
    }
    return best;
  }

  // 选择器全失效时的兜底：取"子元素不多的块"里文本最长的一个。
  // 必须命中 JD 特征词，否则挑战页/错误页里的长文本会被误当成正文。
  const JD_HINTS = /岗位职责|职位描述|工作职责|任职要求|职位要求|工作内容|岗位要求|职责描述|你将负责|我们希望你|职位详情/;

  function longestTextBlock(root) {
    const nodes = root.querySelectorAll('div, section, article');
    let best = '';
    for (const node of nodes) {
      if (node.children.length > 8) continue;
      const text = node.textContent ? node.textContent.trim() : '';
      if (text.length > best.length && text.length >= 80 && JD_HINTS.test(text)) best = text;
    }
    return best;
  }

  // 详情页常带 schema.org JobPosting 结构化数据，薪资是纯数字，不受页面字符混淆影响
  function structuredSalary(doc) {
    for (const item of ldItems(doc)) {
      if (!item || item['@type'] !== 'JobPosting' || !item.baseSalary) continue;
      const value = item.baseSalary.value || item.baseSalary;
      let min = Number(value.minValue !== undefined ? value.minValue : value.value);
      let max = Number(value.maxValue !== undefined ? value.maxValue : value.value);
      if (!min || !max) continue;
      if (value.unitText && /YEAR/i.test(value.unitText)) {
        min = min / 12;
        max = max / 12;
      }
      const minK = Math.round(min / 1000);
      const maxK = Math.round(max / 1000);
      if (minK <= 0 || maxK <= 0) continue;
      return minK + '-' + maxK + 'K';
    }
    return '';
  }

  // JSON-LD 可能直接给对象，也可能用 @graph 包一层
  function ldItems(doc) {
    const out = [];
    for (const node of doc.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const parsed = JSON.parse(node.textContent || '{}');
        const push = (value) => {
          if (Array.isArray(value)) value.forEach(push);
          else if (value && typeof value === 'object') out.push(value);
        };
        push(parsed);
        if (parsed && Array.isArray(parsed['@graph'])) parsed['@graph'].forEach(push);
      } catch (error) {
        // ignore
      }
    }
    return out;
  }

  /**
   * 公司名优先取 structured data 的 hiringOrganization。
   * 详情页上的 .company-name 可能命中「推荐公司 / 最近浏览」这类与岗位无关的模块，
   * 而 JSON-LD 里的招聘主体只描述本页这一条岗位，不会串页。
   */
  function structuredCompany(doc) {
    for (const item of ldItems(doc)) {
      const org = item && item.hiringOrganization;
      const name = typeof org === 'string' ? org : org && org.name;
      if (typeof name === 'string' && name.trim()) return name.trim();
    }
    return '';
  }

  /**
   * 判定一个已加载文档的状态。
   * 返回 'ok' | 'security' | 'login' | 'closed' | 'short' | 'empty'
   */
  function classifyPage(doc) {
    if (!doc) return 'empty';
    if (doc.querySelector(JD_SELECTOR_QUERY)) return 'ok';

    const title = (doc.title || '').trim();
    const body = doc.body ? (doc.body.textContent || '') : '';
    const html = doc.documentElement ? doc.documentElement.innerHTML.slice(0, 30000) : '';

    // BOSS 的 JS 挑战页：标题是"请稍候"，内含 SecurityJsHelper / __zp_stoken__
    if (title.indexOf('请稍候') !== -1) return 'security';
    if (html.indexOf('SecurityJsHelper') !== -1 || html.indexOf('__zp_stoken__') !== -1) return 'security';
    if (/职位已关闭|该职位已下线|职位不存在|已停止招聘|职位已失效/.test(body)) return 'closed';
    if (/\/web\/user\//.test(html) && /登录|注册/.test(body.slice(0, 400))) return 'login';
    if (body.trim().length < 60) return 'short';
    return 'empty';
  }

  // 页面是否已经可以解析：选择器命中，或存在含 JD 特征词的长文本块（选择器改版时兜底）
  function looksLikeDetail(doc) {
    if (doc.querySelector(JD_SELECTOR_QUERY)) return true;
    const text = doc.body ? doc.body.textContent || '' : '';
    if (!JD_HINTS.test(text)) return false;
    return !!longestTextBlock(doc);
  }

  function parseDetailRoot(doc, id) {
    if (!doc) return null;

    // 先判状态再解析。顺序很重要：如果先做兜底抽取，挑战页里的长文本
    // 会被当成 JD，被拦截的记录就会伪装成"抓取成功"。
    const status = classifyPage(doc);
    if (status === 'security' || status === 'login' || status === 'closed') return null;

    let description = pickText(doc, JD_SELECTORS);
    if (!description) description = longestTextBlock(doc);
    if (!description) return null;

    const visibleSalary = pickText(doc, ['.job-banner .salary', '.job-primary .salary', '.info-primary .salary', '.salary']);

    // 三个选择器会互相命中同一批节点，不去重会出现"薪资福利"重复好几遍
    const tags = Array.from(
      new Set(
        Array.from(doc.querySelectorAll('.job-keyword-list li, .job-tags span, .tag-list li'))
          .map((el) => el.textContent.trim())
          .filter(Boolean)
      )
    );

    return {
      id: id,
      title: pickText(doc, ['.job-banner .name h1', '.job-primary .name h1', 'h1', '.job-name']),
      salary: structuredSalary(doc) || (SALARY_OK.test(visibleSalary) ? visibleSalary : ''),
      // 结构化数据优先；退回选择器时只认公司信息区块，不再用裸 .company-name 兜底
      company:
        structuredCompany(doc) ||
        pickText(doc, ['.sider-company .company-name', '.company-info .company-name']),
      location: pickLocation(doc),
      experience: pickText(doc, ['.job-banner .text-experiece', '.job-primary .job-experience', '.job-experience']),
      education: pickText(doc, ['.job-banner .text-degree', '.job-primary .job-degree', '.job-degree']),
      skills: tags,
      description: description.slice(0, 3000),
      url: DETAIL_URL(id),
      detailSource: 'detail-page'
    };
  }

  // ---------------- 两级取数：fetch 优先，被拦则用 iframe 走真实导航 ----------------

  // 解析不出正文时的失败原因：'ok' 表示页面结构在但取不到文本，归入 empty
  function fallbackReason(doc) {
    const status = classifyPage(doc);
    return status === 'ok' ? 'empty' : status;
  }

  /**
   * 直接 fetch 详情页 HTML。
   * 注意：BOSS 对 HTML 请求有服务端风控，未通过时返回 302 到
   * /web/passport/zp/security.html，该页需要执行 JS 才能生成 __zp_stoken__。
   * fetch 只拿到文本不执行脚本，所以这条路只适用于 stoken 仍然有效的场景。
   */
  async function fetchOnce(id) {
    try {
      const response = await fetch(DETAIL_URL(id), { credentials: 'include' });
      if (response.status === 404) return { reason: 'closed' };
      if (response.status === 429) return { reason: 'rate-limit' };
      if (response.status === 403) return { reason: 'security' };
      if (!response.ok) return { reason: 'http-' + response.status };

      const html = await response.text();
      if (!html || html.length < 200) return { reason: 'short' };

      const doc = new DOMParser().parseFromString(html, 'text/html');
      const job = parseDetailRoot(doc, id);
      if (job) return { job: job };

      return { reason: fallbackReason(doc) };
    } catch (error) {
      return { reason: 'network' };
    }
  }

  /**
   * 用隐藏在页面外的同源 iframe 加载详情页。
   * 走的是浏览器真实导航：302 → security.html 的挑战脚本正常执行 →
   * 算出 __zp_stoken__ 写入 cookie → 自动跳回详情页。
   * 全程同源，可以直接读 contentDocument。
   *
   * CSP 是 frame-ancestors 'self' ...，zhipin.com 页面嵌 zhipin.com 属于 self，允许。
   */
  function loadViaIframe(id) {
    return new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.setAttribute('aria-hidden', 'true');
      frame.style.cssText =
        'position:fixed;left:-10000px;top:0;width:420px;height:900px;border:0;opacity:0;pointer-events:none;';

      let settled = false;
      const cleanup = () => {
        try {
          frame.remove();
        } catch (error) {
          // ignore
        }
      };

      const finish = (doc) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(timer);
        setTimeout(cleanup, 60);
        resolve(doc || null);
      };

      const timer = setTimeout(() => finish(null), IFRAME_TIMEOUT);

      const poll = setInterval(() => {
        let doc = null;
        try {
          doc = frame.contentDocument;
        } catch (error) {
          return; // 跨文档时抛错，下一轮再看
        }
        if (!doc || !doc.documentElement) return;
        if (doc.readyState === 'loading') return;

        // 已经拿到 JD 容器（或选择器失效但正文特征命中），成功
        if (looksLikeDetail(doc)) return finish(doc);

        // 还停在挑战页，让它自己算完并跳转，继续等
        const title = (doc.title || '').trim();
        if (title.indexOf('请稍候') !== -1) return;
        if (doc.documentElement.innerHTML.indexOf('SecurityJsHelper') !== -1) return;

        // 明确的终态（已关闭/登录页），没必要再等
        const body = doc.body ? doc.body.textContent || '' : '';
        if (/职位已关闭|该职位已下线|职位不存在|已停止招聘/.test(body)) return finish(doc);
      }, 250);

      frame.src = DETAIL_URL(id);
      (document.body || document.documentElement).appendChild(frame);
    });
  }

  async function resolveOne(id) {
    const first = await fetchOnce(id);
    if (first.job) return first;

    // 被风控或拿到空壳页：用 iframe 让挑战脚本跑一遍再取
    if (first.reason === 'security' || first.reason === 'short' || first.reason === 'empty' || first.reason === 'rate-limit') {
      const doc = await loadViaIframe(id);
      if (!doc) return { reason: 'iframe-timeout', viaIframe: true };

      const job = parseDetailRoot(doc, id);
      if (job) return { job: job, viaIframe: true };

      return { reason: fallbackReason(doc), viaIframe: true };
    }

    return first;
  }

  // ---------------- 批量补全 ----------------

  function bumpReason(reason) {
    state.reasons[reason] = (state.reasons[reason] || 0) + 1;
  }

  /**
   * tasks = [{ id, title }]，与当前页面 DOM 无关，可以在任意 BOSS 页面跑。
   */
  async function runBackfill(tasks) {
    if (state.running) return { started: false, reason: '已有任务进行中' };
    if (!Array.isArray(tasks) || tasks.length === 0) return { started: false, reason: '没有待补记录' };

    state.running = true;
    state.total = tasks.length;
    state.done = 0;
    state.failed = 0;
    state.reasons = {};
    state.aborted = '';
    state.viaIframe = 0;
    state.startedAt = Date.now();

    reportProgress(
      {
        status: 'running',
        total: state.total,
        done: 0,
        failed: 0,
        viaIframe: 0,
        reasons: {},
        aborted: '',
        startedAt: state.startedAt
      },
      `开始补全，共 ${state.total} 条`
    );

    let streak = 0;
    let processed = 0;
    let seq = 0;

    for (const task of tasks) {
      if (!task || !task.id) continue;
      state.lastId = task.id;
      seq += 1;

      const result = await resolveOne(task.id);

      if (result.job) {
        streak = 0;
        if (task.title && (!result.job.title || result.job.title.length < 2)) result.job.title = task.title;
        if (result.viaIframe) state.viaIframe += 1;
        forward([result.job], 'manual');
        state.done += 1;

        const finished = state.done + state.failed;
        // 每条都写日志会淹没控制台，只报里程碑
        const milestone = finished % 10 === 0 || finished === state.total;
        reportProgress(
          { status: 'running', done: state.done, failed: state.failed, viaIframe: state.viaIframe },
          milestone ? `进度 ${finished}/${state.total}${result.viaIframe ? '（iframe 兜底）' : ''}` : ''
        );
      } else {
        streak += 1;
        state.failed += 1;
        bumpReason(result.reason);
        reportProgress(
          {
            status: 'running',
            done: state.done,
            failed: state.failed,
            viaIframe: state.viaIframe,
            reasons: state.reasons
          },
          `#${seq} 失败 · ${task.title || task.id} · ${reasonLabel(result.reason)}`
        );

        // 只有岗位本身的问题才消耗重试次数；被风控拦下来的不算，
        // 否则环境一抖就把整批记录烧成"失败 3 次"永久出局。
        if (!ENV_REASONS.has(result.reason)) {
          forward(
            [
              {
                id: task.id,
                title: task.title || '',
                url: DETAIL_URL(task.id),
                detailSource: 'failed',
                detailError: result.reason
              }
            ],
            'manual'
          );
        }

        if (streak >= BREAKER_THRESHOLD) {
          state.aborted = result.reason;
          state.running = false;
          reportProgress(
            {
              status: 'aborted',
              done: state.done,
              failed: state.failed,
              viaIframe: state.viaIframe,
              reasons: state.reasons,
              aborted: state.aborted
            },
            `已自动中断：连续 ${BREAKER_THRESHOLD} 次「${reasonLabel(state.aborted)}」，剩余记录保留待补`
          );
          return {
            started: true,
            total: state.total,
            done: state.done,
            failed: state.failed,
            aborted: state.aborted
          };
        }
      }

      processed += 1;
      await sleep(DELAY_MIN + Math.random() * (DELAY_MAX - DELAY_MIN));
      if (processed % COOLDOWN_EVERY === 0) {
        await sleep(COOLDOWN_MIN + Math.random() * (COOLDOWN_MAX - COOLDOWN_MIN));
      }
    }

    state.running = false;
    const distribution = Object.keys(state.reasons)
      .map((code) => `${reasonLabel(code)}×${state.reasons[code]}`)
      .join('、');
    reportProgress(
      {
        status: 'done',
        done: state.done,
        failed: state.failed,
        viaIframe: state.viaIframe,
        reasons: state.reasons
      },
      `补全结束：成功 ${state.done} 条，失败 ${state.failed} 条${distribution ? '（' + distribution + '）' : ''}`
    );
    return { started: true, total: state.total, done: state.done, failed: state.failed, aborted: '' };
  }

  async function autoBackfill() {
    try {
      const config = await chrome.storage.local.get('autoDetail');
      if (!config || !config.autoDetail) return;
      const pending = await send({ action: 'getPendingDetails', limit: 20 });
      if (!pending || !pending.success || !pending.tasks || pending.tasks.length === 0) return;
      runBackfill(pending.tasks);
    } catch (error) {
      // ignore
    }
  }

  // ---------------- 打招呼：只把话术填进去，发送交给用户 ----------------

  // 选择器会随 BOSS 改版失效，所以每处都给多候选 + 文本兜底。
  // 全线失败时把话术放进浮层让用户自己复制——功能降级，但不白跑一趟。
  const CHAT_BTN_TEXT = ['立即沟通', '继续沟通', '打招呼'];
  const CHAT_BTN_SELECTOR = [
    '.btn-startchat',
    'a.op-btn-chat',
    '.op-btn-chat',
    '.job-op .btn-primary',
    '.job-banner .btn',
    '.info-primary .btn'
  ];
  const EDITOR_SELECTOR = [
    '.chat-input [contenteditable="true"]',
    '.dialog-container [contenteditable="true"]',
    '.chat-editor [contenteditable="true"]',
    '.edit-area [contenteditable="true"]',
    '#chat-input'
  ];
  const SEND_SELECTOR = ['.send-message', '.btn-send', '.chat-op .btn-sure', '.chat-input .btn'];

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return getComputedStyle(el).visibility !== 'hidden';
  }

  function findChatButton() {
    for (const selector of CHAT_BTN_SELECTOR) {
      const el = document.querySelector(selector);
      if (visible(el)) return el;
    }
    // 文本兜底：BOSS 换 class 的概率远高于换文案
    const candidates = document.querySelectorAll('a, button, div[role="button"], span[class*="btn"]');
    for (const el of candidates) {
      const text = (el.textContent || '').trim();
      if (!text || text.length > 8) continue;
      if (!CHAT_BTN_TEXT.some((word) => text === word || text.indexOf(word) === 0)) continue;
      if (visible(el)) return el;
    }
    return null;
  }

  function findEditor() {
    for (const selector of EDITOR_SELECTOR) {
      const el = document.querySelector(selector);
      if (visible(el)) return el;
    }
    // 兜底取最后一个可见的 contenteditable：聊天框通常挂在 DOM 尾部或浮层里
    const all = Array.from(document.querySelectorAll('[contenteditable="true"]')).filter(visible);
    return all.length ? all[all.length - 1] : null;
  }

  function findSendButton() {
    for (const selector of SEND_SELECTOR) {
      const el = document.querySelector(selector);
      if (visible(el)) return el;
    }
    for (const el of document.querySelectorAll('button, a, div[class*="send"]')) {
      if ((el.textContent || '').trim() === '发送' && visible(el)) return el;
    }
    return null;
  }

  /**
   * 找「已向BOSS发送消息」弹窗。
   * BOSS 新版点「立即沟通」是**服务端直接发预设招呼语**，不打开输入框，只弹这个确认框。
   * 它是唯一能拿到「实际发出去的是什么」的地方，所以必须读回来：既用于比对话术，
   * 也用于把队列状态记成真实结果——漏记会导致同一家 HR 被骚扰两次。
   */
  function findSentDialog() {
    const marks = Array.from(document.querySelectorAll('div, section, span, h3, p'));
    const title = marks.find(
      (el) => visible(el) && (el.textContent || '').trim() === '已向BOSS发送消息'
    );
    if (!title) return null;

    // 从标题往上找弹窗容器：宽度突变或出现 dialog/modal 类名即为边界
    let box = title;
    for (let i = 0; i < 6 && box.parentElement; i += 1) {
      const next = box.parentElement;
      const cls = String(next.className || '');
      box = next;
      if (/dialog|modal|popup|confirm/i.test(cls)) break;
      if ((next.innerText || '').length > 240) break;
    }
    return { box: box, text: sentTextOf(box) };
  }

  // 弹窗里的正文 = 实际发出的内容。剔除标题、按钮与那行「如需修改…」提示。
  // 不能直接用整块 innerText：两个按钮在同一行时会被拼成「留在本页继续沟通」，
  // 混进正文里，导致与配置话术永远比对不一致。
  function sentTextOf(box) {
    if (!box) return '';
    const skip = (text) =>
      !text ||
      text === '已向BOSS发送消息' ||
      text === '留在本页' ||
      text === '继续沟通' ||
      text === '知道了' ||
      text === '关闭' ||
      text.indexOf('如需修改') === 0;
    const found = [];
    const walk = (node) => {
      const children = Array.from(node.children || []);
      if (children.length === 0) {
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (!skip(text)) found.push(text);
        return;
      }
      children.forEach(walk);
    };
    walk(box);
    // 正文是其中最长的独立段落
    found.sort((a, b) => b.length - a.length);
    return found[0] || '';
  }

  // 关掉弹窗本身不涉及任何对外动作，纯 UI 收尾，替用户省一次点击。
  function closeDialog(box) {
    if (!box) return false;
    const wanted = ['留在本页', '知道了', '关闭'];
    const clickable = Array.from(box.querySelectorAll('button, a, span, div'));
    for (const el of clickable) {
      const text = (el.textContent || '').trim();
      if (wanted.indexOf(text) >= 0 && visible(el)) {
        el.click();
        return true;
      }
    }
    try {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
    } catch (error) {
      // 关不掉也不影响记录，弹窗会自己超时
    }
    return false;
  }

  // 只忽略空白与标点差异，措辞不同才算不一致
  function sameText(a, b) {
    const norm = (s) => String(s || '').replace(/[\s,，。.!！?？、:：;；"'“”‘’()（）]/g, '');
    return norm(a) === norm(b);
  }

  function waitFor(fn, timeout) {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        const found = fn();
        if (found) return resolve(found);
        if (Date.now() - started > timeout) return resolve(null);
        setTimeout(tick, 250);
      };
      tick();
    });
  }

  /**
   * 往富文本输入框里写字。
   * BOSS 用的是 contenteditable（类 ProseMirror），直接改 textContent 不会触发框架的
   * input 事件，发送按钮会一直是灰的。execCommand 走的是浏览器原生输入路径，
   * 会正常派发 beforeinput/input，所以优先用它。
   */
  function fillEditor(editor, text) {
    try {
      editor.focus();
      const range = document.createRange();
      range.selectNodeContents(editor);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } catch (error) {
      // 选不中就算了，下面还有兜底
    }

    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch (error) {
      inserted = false;
    }

    if (!inserted || !(editor.textContent || '').trim()) {
      editor.textContent = text;
      try {
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      } catch (error) {
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    editor.focus();
  }

  function highlight(el) {
    if (!el) return;
    const outline = el.style.outline;
    const offset = el.style.outlineOffset;
    el.style.outline = '3px solid #00b38a';
    el.style.outlineOffset = '2px';
    setTimeout(() => {
      el.style.outline = outline;
      el.style.outlineOffset = offset;
    }, 8000);
  }

  // 浮层用 shadow root，避免和 BOSS 的全局样式互相污染
  function overlay(tone, title, detail, actionLabel, onAction) {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:2147483647';
    const shadow = host.attachShadow({ mode: 'open' });
    const wrap = document.createElement('div');
    wrap.style.cssText =
      'font:13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;' +
      'background:#1f1f1f;color:#fff;padding:14px 16px;border-radius:10px;' +
      'max-width:320px;box-shadow:0 6px 24px rgba(0,0,0,.35)';
    const head = document.createElement('div');
    head.style.cssText = 'font-weight:600;margin-bottom:4px;color:' + (tone === 'warn' ? '#ffb454' : '#2ed8b6');
    head.textContent = title;
    const body = document.createElement('div');
    body.style.cssText = 'color:#d0d7de;word-break:break-word';
    body.textContent = detail;
    wrap.appendChild(head);
    wrap.appendChild(body);

    if (actionLabel) {
      const btn = document.createElement('button');
      btn.textContent = actionLabel;
      btn.style.cssText =
        'margin-top:10px;padding:6px 12px;border:1px solid #00b38a;border-radius:6px;' +
        'background:transparent;color:#2ed8b6;font:12px inherit;cursor:pointer';
      btn.addEventListener('click', () => {
        if (onAction) onAction();
        host.remove();
      });
      wrap.appendChild(btn);
    }

    shadow.appendChild(wrap);
    document.documentElement.appendChild(host);
    setTimeout(() => host.remove(), actionLabel ? 30000 : 5100);
    return host;
  }

  // ---- 批量沟通（B 档）----
  // 单条打招呼与批量共用同一条执行路径，差别只有两点：批量时页面顶部有一条
  // 进度条，并且要把结果回报给后台，好让游标往前走。

  function reportGreet(payload) {
    try {
      const sent = chrome.runtime.sendMessage(Object.assign({ action: 'greetResult' }, payload));
      if (sent && sent.catch) sent.catch(() => {});
    } catch (error) {
      // 后台不在也无所谓，页面上的提示照样有用
    }
  }

  function batchBanner(batch, jobId) {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647';
    const shadow = host.attachShadow({ mode: 'open' });
    const bar = document.createElement('div');
    bar.style.cssText =
      'display:flex;align-items:center;gap:12px;padding:9px 14px;background:#14181c;color:#fff;' +
      'font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;' +
      'box-shadow:0 2px 12px rgba(0,0,0,.45)';

    const label = document.createElement('div');
    label.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    const company = batch.company || '未知公司';
    const title = batch.title || '';
    label.textContent = '第 ' + batch.index + '/' + batch.total + ' 条 · ' + company + (title ? ' · ' + title : '');

    const tools = document.createElement('div');
    tools.style.cssText = 'display:flex;gap:8px;flex:none';

    const mk = (text, color, onClick) => {
      const btn = document.createElement('button');
      btn.textContent = text;
      btn.style.cssText =
        'padding:4px 10px;border:1px solid ' + color + ';border-radius:6px;background:transparent;' +
        'color:' + color + ';font:12px inherit;cursor:pointer';
      btn.addEventListener('click', onClick);
      return btn;
    };

    const skip = mk('跳过这条', '#ffb454', () => {
      label.textContent = '已跳过，正在切下一条…';
      reportGreet({ jobId: jobId, status: 'skipped', reason: 'manual', taskId: batch.taskId });
    });
    const pause = mk('暂停', '#8b98a5', () => {
      label.textContent = '已暂停。回数据页可以继续。';
      reportGreet({ jobId: jobId, status: 'paused', reason: 'manual', taskId: batch.taskId });
    });
    const stop = mk('结束', '#ff6b6b', () => {
      label.textContent = '已结束本轮。';
      reportGreet({ jobId: jobId, status: 'stopped', reason: 'manual', taskId: batch.taskId });
    });

    tools.appendChild(skip);
    tools.appendChild(pause);
    tools.appendChild(stop);
    bar.appendChild(label);
    bar.appendChild(tools);
    shadow.appendChild(bar);
    document.documentElement.appendChild(host);
    return host;
  }

  // 两个按钮的提示框：不确定的时候必须让用户裁决，不能替用户猜
  function overlayAsk(title, detail, choices) {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const wrap = document.createElement('div');
    wrap.style.cssText =
      'position:fixed;right:20px;bottom:20px;z-index:2147483647;background:#1f1f1f;color:#fff;' +
      'padding:14px 16px;border-radius:10px;max-width:320px;box-shadow:0 6px 24px rgba(0,0,0,.35)';
    const head = document.createElement('div');
    head.style.cssText = 'font-weight:600;margin-bottom:4px;color:#ffb454';
    head.textContent = title;
    const body = document.createElement('div');
    body.style.cssText = 'color:#d0d7de;word-break:break-word';
    body.textContent = detail;
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;margin-top:10px';
    (choices || []).forEach((choice) => {
      const btn = document.createElement('button');
      btn.textContent = choice.label;
      btn.style.cssText =
        'padding:6px 12px;border:1px solid #00b38a;border-radius:6px;background:transparent;' +
        'color:#2ed8b6;font:12px inherit;cursor:pointer';
      btn.addEventListener('click', () => {
        host.remove();
        if (choice.cb) choice.cb();
      });
      row.appendChild(btn);
    });
    wrap.appendChild(head);
    wrap.appendChild(body);
    wrap.appendChild(row);
    shadow.appendChild(wrap);
    document.documentElement.appendChild(host);
    return host;
  }

  /**
   * 等用户把话发出去，再判定结果。
   * 沟通不幂等：记错成"已发"用户会以为投过了，记错成"没发"会导致重复骚扰，
   * 所以输入框没清空时不猜，直接问人。
   */
  function watchSend(editor, sendBtn, onDone) {
    let settled = false;
    const finish = (status, reason) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('click', onClick, true);
      onDone(status, reason);
    };

    const askUser = () => {
      overlayAsk('没检测到发送成功', '这条消息实际发出去了吗？', [
        { label: '发出去了', cb: () => finish('greeted', 'manual-confirm') },
        { label: '没反应', cb: () => finish('failed', 'uncertain') }
      ]);
      // 15 秒不回应按"没发出"算，否则整条队列会卡在这一页
      setTimeout(() => finish('failed', 'uncertain-timeout'), 15000);
    };

    const afterAction = () => {
      // 发送有网络延迟，1.2 秒后再看输入框有没有被清空
      setTimeout(() => {
        const left = String(editor.value || '').trim() || (editor.textContent || '').trim();
        if (!left) return finish('greeted', '');
        askUser();
      }, 1200);
    };

    const onKey = (event) => {
      if (event.key !== 'Enter' || event.shiftKey) return;
      if (event.target !== editor && !editor.contains(event.target)) return;
      afterAction();
    };

    const onClick = (event) => {
      if (!sendBtn) return;
      if (event.target !== sendBtn && !sendBtn.contains(event.target)) return;
      afterAction();
    };

    document.addEventListener('keydown', onKey, true);
    document.addEventListener('click', onClick, true);
  }

  function currentJobId() {
    const matched = location.pathname.match(/job_detail\/([^/.?]+)/);
    return matched ? matched[1] : '';
  }

  /**
   * 打开详情页后检查有没有待填的话术。
   * 任务由数据页写进 storage（greetTasks 以 jobId 为键），这里按当前 URL 取自己那条，
   * 取不到就不动手——避免在用户正常浏览时莫名填字。
   */
  async function maybeGreet() {
    let tasks;
    try {
      const stored = await chrome.storage.local.get('greetTasks');
      tasks = stored && stored.greetTasks && typeof stored.greetTasks === 'object' ? stored.greetTasks : null;
    } catch (error) {
      return;
    }
    if (!tasks) return;

    // 过期的顺手清掉：5 分钟还没用上的任务，多半是人已经走开了
    const now = Date.now();
    let dirty = false;
    for (const key of Object.keys(tasks)) {
      if (!tasks[key] || now - (tasks[key].at || 0) > 5 * 60 * 1000) {
        delete tasks[key];
        dirty = true;
      }
    }

    const id = currentJobId();
    const task = id ? tasks[id] : null;
    if (task) {
      delete tasks[id];
      dirty = true;
    }
    if (dirty) {
      try {
        await chrome.storage.local.set({ greetTasks: tasks });
      } catch (error) {
        // 清理失败不影响主流程
      }
    }
    if (!task) return;

    // 批量任务会带 batch 元信息：用它画顶部进度条，并把结果回报给后台推进游标
    const batch = task.batch && typeof task.batch === 'object' ? task.batch : null;
    const jobId = batch ? String(batch.jobId || id) : String(id || '');
    if (batch) batchBanner(batch, jobId);

    const button = await waitFor(findChatButton, 10000);
    if (!button) {
      overlay('warn', '没找到「立即沟通」按钮', '页面可能改版了。话术已复制，手动贴进聊天框即可。', '复制话术', () =>
        copyText(task.text)
      );
      if (batch) reportGreet({ jobId: jobId, status: 'failed', reason: 'no-button', taskId: batch.taskId });
      return;
    }

    const report = (status, reason, sent) => {
      if (batch) {
        reportGreet({
          jobId: jobId,
          status: status,
          reason: reason || '',
          sent: sent || '',
          taskId: batch.taskId
        });
        return;
      }
      // 单条也要在「真的发出去」之后才落痕迹。数据页原来一点就写 greeted，
      // 会把没发的算成已发，去重就失效了。
      if (status !== 'greeted' || !jobId) return;
      try {
        const reply = chrome.runtime.sendMessage({ action: 'greetDone', jobId: jobId, sent: sent || '' });
        if (reply && reply.catch) reply.catch(() => {});
      } catch (error) {
        // 后台不在也不影响页面提示
      }
    };

    // 按钮文案决定 BOSS 接下来做什么，这不能猜：
    // 「立即沟通」= 服务端直接发出预设招呼语，不打开输入框；
    // 「继续沟通」= 打开聊天面板，才有输入框可填。两者动作完全相反。
    const label = (button.textContent || '').trim();
    if (label === '立即沟通' || label === '打招呼') {
      askUserToClick(button, task, report);
      return;
    }

    // 已有会话：打开聊天面板填话术，发送仍旧交给人按 Enter
    button.click();
    const editor = await waitFor(findEditor, 10000);
    if (!editor) {
      overlay('warn', '聊天框没打开', '可能被安全验证拦了，或新版把聊天开在了新标签页。话术已复制。', '复制话术', () =>
        copyText(task.text)
      );
      report('failed', 'no-editor');
      return;
    }
    finishWithEditor(editor, task, report);
  }

  // 把话术填进聊天框，并等用户按 Enter；结果由 watchSend 回报
  function finishWithEditor(editor, task, report) {
    fillEditor(editor, task.text);
    const send = findSendButton();
    highlight(send);
    overlay(
      'ok',
      '话术已填好',
      send ? '检查一下措辞，按 Enter 或点绿色高亮的发送键。' : '检查一下措辞，按 Enter 发送。',
      ''
    );
    watchSend(editor, send, (status, reason) => report(status, reason));
  }

  /**
   * 让用户亲手点「立即沟通」。
   *
   * 发送是这个扩展里风控权重最高的动作：脚本 click 和真人 click 在服务端看起来完全不同，
   * 而账号刚因同类行为被停用过，所以这里只高亮 + 挂监听，绝不代点。
   * 点完之后两种结局都要接住：
   *   a) 弹「已向BOSS发送消息」→ 消息已发出，读正文比对、关弹窗、如实记 greeted
   *   b) 打开聊天面板 → 走填话术那条路（发送仍需人按 Enter）
   */
  function askUserToClick(button, task, report) {
    let settled = false;
    let ticker = null;
    let glowTimer = null;
    const startedId = currentJobId();

    const stopWatch = () => {
      document.removeEventListener('click', onClick, true);
      if (ticker) clearInterval(ticker);
      if (glowTimer) clearInterval(glowTimer);
      ticker = null;
      glowTimer = null;
    };

    const finish = (status, reason, sent) => {
      if (settled) return;
      settled = true;
      stopWatch();
      report(status, reason, sent);
    };

    highlight(button);
    // 高亮 8 秒会褪色，用户可能要想一会儿，逐次补亮（最多 5 次）
    let glow = 0;
    glowTimer = setInterval(() => {
      if (settled || glow >= 5) return clearInterval(glowTimer);
      glow += 1;
      highlight(button);
    }, 6000);

    overlay(
      'ok',
      '轮到你点一下',
      '点绿色高亮的「立即沟通」。BOSS 会发出你在【设置打招呼语】里配好的内容，扩展不代点。',
      ''
    );

    const onClick = (event) => {
      const target = event.target;
      if (target !== button && !button.contains(target)) return;
      document.removeEventListener('click', onClick, true);

      let waited = 0;
      ticker = setInterval(() => {
        if (settled) return clearInterval(ticker);

        // 点了之后整页跳到聊天页，说明会话已建立（消息已经发出去）
        if (currentJobId() !== startedId) return finish('greeted', 'navigated');

        const dialog = findSentDialog();
        if (dialog) {
          clearInterval(ticker);
          ticker = null;
          const sent = dialog.text || '';
          // 先让用户看清发出去的是什么，再替他关掉弹窗（关弹窗不涉及任何对外动作）
          setTimeout(() => closeDialog(dialog.box), 1200);
          if (task.text && sent && !sameText(task.text, sent)) {
            overlay(
              'warn',
              'BOSS 发的是预设语',
              '实际发出「' + sent.slice(0, 60) + '」，与你配的话术不一致。\n去 BOSS【消息通知-设置打招呼语】改成同一句再继续。',
              ''
            );
            return finish('greeted', 'preset-mismatch', sent);
          }
          overlay('ok', '已发出', 'BOSS 已发送「' + (sent || '预设招呼语').slice(0, 60) + '」。', '');
          return finish('greeted', 'auto-preset', sent);
        }

        const editor = findEditor();
        if (editor) {
          settled = true;
          stopWatch();
          finishWithEditor(editor, task, report);
          return;
        }

        waited += 300;
        if (waited >= 12000) {
          clearInterval(ticker);
          ticker = null;
          overlayAsk('没检测到结果', '这条消息实际发出去了吗？', [
            { label: '发出去了', cb: () => finish('greeted', 'manual-confirm') },
            { label: '没反应', cb: () => finish('failed', 'uncertain') }
          ]);
          setTimeout(() => finish('failed', 'uncertain-timeout'), 15000);
        }
      }, 300);
    };

    document.addEventListener('click', onClick, true);

    // 30 秒没点只提示，不自动跳过也不自动发——漏发和误发都不可接受
    setTimeout(() => {
      if (settled) return;
      overlay('warn', '这条还没点', '点绿色高亮的「立即沟通」，或按页面顶部【跳过这条】放弃它。', '');
    }, 30000);
  }

  function copyText(text) {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch (error) {
      return false;
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const action = message && message.action;

    if (action === 'ping') {
      sendResponse({ ok: true, seen: seen.size, backfill: state });
      return false;
    }

    if (action === 'backfill') {
      if (state.running) {
        sendResponse({ started: false, reason: '已有任务进行中', backfill: state });
        return false;
      }
      // 立刻回执，进度靠 progress 轮询
      runBackfill(message.tasks).catch(() => {
        state.running = false;
      });
      sendResponse({ started: true, total: (message.tasks || []).length });
      return false;
    }

    if (action === 'progress') {
      sendResponse({ ok: true, backfill: state });
      return false;
    }

    return false;
  });

  // 页面空闲后检查是否需要自动补全
  setTimeout(autoBackfill, 2500);
  // 打招呼任务要更早执行：人已经在等聊天框出现，等 2.5 秒太慢
  setTimeout(maybeGreet, 600);
})();
