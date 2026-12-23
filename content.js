// 隔离世界脚本 - 采集引擎 v5
// 职责：1) 中转 interceptor.js 的接口数据；2) 按 jobId 补全 JD 正文。

(function () {
  'use strict';

  // 面板发现某个 BOSS 标签页里的脚本无应答（扩展更新后旧标签页的 content script
  // 已断开）时，会用 chrome.scripting 把这两个脚本重新注入一次再重试。
  // 重复注入不能让 onMessage 监听器叠加，否则一次请求回多次、采集也会记两遍。
  if (globalThis.__bjfContentLoaded) return;
  globalThis.__bjfContentLoaded = true;

  const CHANNEL = '__bzpCollector';
  const MAX_SEEN = 5000;

  // 边刷边存：默认开启。关掉后浏览 BOSS 列表/搜索页采到的岗位直接丢弃、不入库；
  // 手动提取与补全 JD 是明确动作，不受这个开关影响。
  // 读 storage 而不是 localStorage：设置存在 storage，面板改了这里能实时跟着变，不用刷页面。
  let autoSave = true;
  try {
    chrome.storage.local.get('autoSave', (cfg) => {
      if (cfg && cfg.autoSave === false) autoSave = false;
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.autoSave) autoSave = changes.autoSave.newValue !== false;
    });
  } catch (error) {
    // 读不到设置就按默认开
  }

  // ---- 沟通行为日志 ----
  // 单独包一层的原因：① 统一前缀，控制台里按「BOSS助手」一筛就是全部沟通链路；
  // ② 有些站点会重写 console，直接调用一旦抛错会把主流程带崩，这里吞掉异常。
  // 日志只写「做了什么、结果如何」，不打印完整话术（截断到 40 字），避免刷屏。
  const LOG_TAG = '[BOSS助手]';
  function glog() {
    try {
      const args = Array.prototype.slice.call(arguments);
      console.log.apply(console, ['%c' + LOG_TAG, 'background:#00b38a;color:#fff;padding:1px 5px;border-radius:3px'].concat(args));
    } catch (error) {
      /* 日志失败不影响任何业务 */
    }
  }
  function gwarn() {
    try {
      const args = Array.prototype.slice.call(arguments);
      console.warn.apply(console, ['%c' + LOG_TAG, 'background:#c98b00;color:#fff;padding:1px 5px;border-radius:3px'].concat(args));
    } catch (error) {
      /* 同上 */
    }
  }
  function gsec(ms) {
    return (Math.round(Number(ms) / 100) / 10) + 's';
  }
  function gcut(text, n) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  // ---- 侧边栏「控制台」----
  // glog/gwarn 打的是岗位详情页的 DevTools 控制台，人得先想起「右键检查」才看得到；
  // 侧边栏那个常驻控制台读的是 storage 的 logs 键（和补全进度同一份）。
  // 所以沟通行为要另走这条线：批量跑起来之后，人只在侧边栏看，不会去翻 DevTools。
  //
  // 粒度按「关键节点」：一条沟通最多三行（就绪 / 按下 / 结果）。
  // 不把倒计时、命中信号这些细节塞进来——面板只留 200 行，
  // 25 条 × 20 行的写法会把一轮批量自己挤掉。细节仍在 DevTools 里。
  function gpanel(text) {
    const line = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    if (!line) return;
    try {
      chrome.runtime.sendMessage({ action: 'log', text: line }, () => {
        void chrome.runtime.lastError;
      });
    } catch (error) {
      /* 面板日志失败不影响发送本身 */
    }
  }
  // 日志前缀：批量带序号，单条不带——则一眼能分清「这一行属于第几条」
  function gtag(batch) {
    return batch ? '沟通 ' + (batch.index || '?') + '/' + (batch.total || '?') : '单条沟通';
  }
  // 一条沟通的结论翻成面板上那一行。顺序按「要不要人去处理」排：
  // 待确认 / 失败 要人看，已发送 不用管（侧边栏按关键词上色，见 panel.js lineClass）
  function gresult(status, reason, sent) {
    const say = gcut(sent, 30);
    if (status === 'greeted') {
      if (reason === 'unverified') return '待确认 · 点了但 12 秒没等到确认，去【消息】看一眼';
      if (reason === 'preset-mismatch') return '已发送（BOSS 发的是预设语，不是你配的话术）';
      return '已发送' + (say ? ' · 「' + say + '」' : '');
    }
    if (status === 'skipped') return '已跳过 · 你这轮不要它了';
    if (status === 'paused') return '已取消 · 暂停本轮（本条不会再发出去）';
    if (status === 'stopped') return '已取消 · 结束本轮';
    if (reason === 'quota') return '失败 · BOSS 拒了（配额或频控），今天先停手';
    if (reason === 'no-editor') return '失败 · 聊天框没打开（可能被安全验证拦了）';
    if (reason === 'no-button') return '失败 · 没找到「立即沟通」按钮';
    return '失败' + (reason ? ' · ' + reason : '');
  }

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
    'iframe-timeout': '详情页加载超时',
    'closed-text': '页面提示职位已关闭',
    redirect: '跳转到了别的岗位',
    'http-404': '详情页 404',
    'http-410': '详情页 410',
    unknown: '原因未知'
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
    // 关掉边刷边存时不记 seen、不发消息：之后重新打开，这批岗位还能正常入库
    if (source !== 'manual' && !autoSave) return;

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

  // 岗位下架/关闭的文案。补全和「校验下架」共用，避免一边认「已下线」另一边不认。
  const CLOSED_RE = /职位已关闭|该职位已下线|职位不存在|已停止招聘|职位已失效|职位已下架/;

  /**
   * 页面里有没有明确的「岗位没了」文案。返回命中位置（'' 表示没有）。
   * 命中整页命中的情况下还要排除推荐区块：推荐卡片是别的岗位，可能带「已关闭」字样，
   * 不摘掉就会把正常岗位误判为下架。
   */
  function closedText(doc) {
    if (!doc) return '';
    if (CLOSED_RE.test(doc.title || '')) return '标题';
    const body = doc.body;
    if (!body) return '';
    if (!CLOSED_RE.test(body.textContent || '')) return ''; // 快路径：整页没这几个词就不用克隆
    const main = body.querySelector('.job-banner, .job-detail, .job-detail-box, #main, .main');
    if (main && CLOSED_RE.test(main.textContent || '')) return '主区域';
    const clone = body.cloneNode(true);
    clone.querySelectorAll('[class*="recommend"], [class*="similar"], [class*="related"], .job-list, .hot-job')
      .forEach((el) => el.remove());
    if (CLOSED_RE.test(clone.textContent || '')) return '正文';
    return '';
  }

  function idFromUrl(url) {
    const matched = String(url || '').match(/job_detail\/([^/?#.]+)/);
    return matched ? matched[1] : '';
  }

  // ---------------- 上线时间的唯一官方线索：jobStatusDesc ----------------
  // BOSS 在 2024-05 之后把详情接口里的 lastModifyTime 移除了，精确发布时间已经拿不到；
  // 只剩 jobStatusDesc 这个粗标签：「最新」≈ 一周内发布，「招聘中」≈ 超过一周。
  // 它一般躺在详情页 SSR 的内联状态 JSON 里（可能被转义成 \" 或 \uXXXX），
  // 所以直接从文档源码里按字段名抠，比依赖某个具体选择器稳。
  const HINT_ALIAS = { 最新: 'new', 招聘中: 'recruiting' };

  function normalizePublishHint(raw) {
    const text = String(raw == null ? '' : raw).trim();
    return HINT_ALIAS[text] || '';
  }

  function decodeJsString(raw) {
    return String(raw || '').replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }

  /** 从详情页文档里读 BOSS 的发布粗标签：'new'（一周内）| 'recruiting'（超一周）| '' */
  function readPublishHint(doc) {
    if (!doc) return '';
    let html = '';
    try {
      html = doc.documentElement ? doc.documentElement.innerHTML : '';
    } catch (error) {
      return '';
    }
    if (!html || html.indexOf('jobStatusDesc') === -1) return '';
    const patterns = [
      /"jobStatusDesc"\s*:\s*"((?:[^"\\]|\\.)*)"/,
      /\\"jobStatusDesc\\"\s*:\s*\\"((?:[^"\\]|\\.)*)\\"/,
      /jobStatusDesc\s*[:=]\s*["']([^"']{1,20})["']/
    ];
    for (const pattern of patterns) {
      const matched = html.match(pattern);
      if (!matched) continue;
      const hint = normalizePublishHint(decodeJsString(matched[1]));
      if (hint) return hint;
    }
    return '';
  }

  /** 这个文档标注的是哪一条岗位：canonical → og:url → JSON-LD。取不到返回 '' */
  function pageJobId(doc) {
    if (!doc) return '';
    const canonical = doc.querySelector('link[rel="canonical"]');
    const fromCanonical = idFromUrl(canonical && canonical.getAttribute ? canonical.getAttribute('href') : '');
    if (fromCanonical) return fromCanonical;
    for (const meta of Array.from(doc.querySelectorAll('meta[property="og:url"], meta[name="url"]'))) {
      const id = idFromUrl(meta.getAttribute('content'));
      if (id) return id;
    }
    for (const item of ldItems(doc)) {
      const id = idFromUrl(item && (item.url || item['@id']));
      if (id) return id;
    }
    return '';
  }

  /**
   * 判定一个已加载文档的状态。
   * 返回 'ok' | 'security' | 'login' | 'closed' | 'short' | 'empty'
   */
  function classifyPage(doc) {
    if (!doc) return 'empty';
    // 关闭判定排在「有 JD 容器」前面：下架页有时仍留着 JD 容器，
    // 先看容器会把已关闭岗位当成正常页解析出正文（校验和补全都会中招）。
    if (closedText(doc)) return 'closed';
    if (doc.querySelector(JD_SELECTOR_QUERY)) return 'ok';

    const title = (doc.title || '').trim();
    const body = doc.body ? (doc.body.textContent || '') : '';
    const html = doc.documentElement ? doc.documentElement.innerHTML.slice(0, 30000) : '';

    // BOSS 的 JS 挑战页：标题是"请稍候"，内含 SecurityJsHelper / __zp_stoken__
    if (title.indexOf('请稍候') !== -1) return 'security';
    if (html.indexOf('SecurityJsHelper') !== -1 || html.indexOf('__zp_stoken__') !== -1) return 'security';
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
      publishHint: readPublishHint(doc),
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
   * 用隐藏在页面外的同源 iframe 加载任意同源地址。
   * 走的是浏览器真实导航：302 → security.html 的挑战脚本正常执行 →
   * 算出 __zp_stoken__ 写入 cookie → 自动跳回目标页。
   * 全程同源，可以直接读 contentDocument。
   *
   * CSP 是 frame-ancestors 'self' ...，zhipin.com 页面嵌 zhipin.com 属于 self，允许。
   *
   * @param {string} url 同源地址
   * @param {(doc: Document) => boolean} ready 判定「已经到目标页，可以解析」
   * @param {(doc: Document) => boolean} [terminal] 判定「明确的终态，不用再等」
   */
  function loadFrame(url, ready, terminal) {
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

        // 已经到目标页（详情页看 JD 容器 / 公司主页看公司区块），成功
        if (ready(doc)) return finish(doc);

        // 还停在挑战页，让它自己算完并跳转，继续等
        const title = (doc.title || '').trim();
        if (title.indexOf('请稍候') !== -1) return;
        if (doc.documentElement.innerHTML.indexOf('SecurityJsHelper') !== -1) return;

        // 明确的终态（已关闭/登录页），没必要再等
        if (terminal && terminal(doc)) return finish(doc);
      }, 250);

      frame.src = url;
      (document.body || document.documentElement).appendChild(frame);
    });
  }

  /** 详情页的终态：岗位没了，等下去也不会变成可解析的页面 */
  function isClosedDoc(doc) {
    return !!closedText(doc);
  }

  /** 兼容老调用点：批量补全要的是详情页 */
  function loadViaIframe(id) {
    return loadFrame(DETAIL_URL(id), looksLikeDetail, isClosedDoc);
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

  // ---------------- 下架校验：按 jobId 静默复查「还在不在招」 ----------------
  // 和补全共用取数通道（fetch → 屏外 iframe），但不回写 JD，只回答三态：
  //   alive   详情页解析出这条岗位的 JD 容器 → 写 aliveAt
  //   closed  404 / 明确的关闭文案 / 页面标的是别的岗位 → 写 closedAt
  //   unknown 风控、登录、限流、超时、空壳 → 什么都不写（宁可不删，不误删）
  // 节奏和熔断沿用补全那套：连续 3 次环境类失败就停，别把 IP 送进验证码。
  const vstate = {
    running: false,
    total: 0,
    done: 0,
    alive: 0,
    closed: 0,
    unknown: 0,
    reasons: {},
    aborted: '',
    startedAt: 0
  };

  function bumpVReason(reason) {
    vstate.reasons[reason] = (vstate.reasons[reason] || 0) + 1;
  }

  function reportValidate(patch, note, results) {
    try {
      chrome.runtime.sendMessage({
        action: 'validateProgress',
        patch: patch || {},
        note: note || '',
        results: results && results.length ? results : null
      }, () => {
        void chrome.runtime.lastError;
      });
    } catch (error) {
      // 后台暂时不可用不影响校验本身
    }
  }

  // 只给结论，不解析字段
  function classifyCheck(doc, id) {
    if (!doc) return { state: 'unknown', reason: 'empty' };
    if (closedText(doc)) return { state: 'closed', reason: 'closed-text' };
    const title = (doc.title || '').trim();
    if (title.indexOf('请稍候') !== -1) return { state: 'unknown', reason: 'security' };
    const html = doc.documentElement ? doc.documentElement.innerHTML.slice(0, 30000) : '';
    if (html.indexOf('SecurityJsHelper') !== -1 || html.indexOf('__zp_stoken__') !== -1) {
      return { state: 'unknown', reason: 'security' };
    }
    const bodyText = doc.body ? (doc.body.textContent || '') : '';
    if (/\/web\/user\//.test(html) && /登录|注册/.test(bodyText.slice(0, 400))) {
      return { state: 'unknown', reason: 'login' };
    }
    // 302 到别的岗位页（推荐位/列表页）：原岗位已经不在了，也不能拿别人的 JD 当「在招」
    const pageId = pageJobId(doc);
    if (pageId && pageId !== String(id)) return { state: 'closed', reason: 'redirect' };
    if (doc.querySelector(JD_SELECTOR_QUERY) || looksLikeDetail(doc)) {
      // 顺手带出发布粗标签；页面里没有就空着，不额外发请求
      return { state: 'alive', reason: '', hint: readPublishHint(doc) };
    }
    if (bodyText.trim().length < 60) return { state: 'unknown', reason: 'short' };
    return { state: 'unknown', reason: 'empty' };
  }

  async function checkOnce(id) {
    try {
      const response = await fetch(DETAIL_URL(id), { credentials: 'include' });
      if (response.status === 404 || response.status === 410) {
        return { state: 'closed', reason: 'http-' + response.status };
      }
      if (response.status === 429) return { state: 'unknown', reason: 'rate-limit', retryIframe: true };
      if (response.status === 403) return { state: 'unknown', reason: 'security', retryIframe: true };
      if (!response.ok) return { state: 'unknown', reason: 'http-' + response.status };
      const html = await response.text();
      if (!html || html.length < 200) return { state: 'unknown', reason: 'short', retryIframe: true };
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const verdict = classifyCheck(doc, id);
      if (verdict.state === 'unknown' && (verdict.reason === 'security' || verdict.reason === 'short' || verdict.reason === 'empty')) {
        verdict.retryIframe = true;
      }
      return verdict;
    } catch (error) {
      return { state: 'unknown', reason: 'network' };
    }
  }

  async function resolveCheck(id) {
    const first = await checkOnce(id);
    if (first.state !== 'unknown' || !first.retryIframe) return first;

    // 挑战页 / 空壳页：用屏外 iframe 走一次真实导航再判
    const frameReady = (d) => {
      if (closedText(d) || looksLikeDetail(d)) return true;
      const title = (d.title || '').trim();
      if (title.indexOf('请稍候') !== -1) return false;
      const html = d.documentElement ? d.documentElement.innerHTML.slice(0, 3000) : '';
      if (html.indexOf('SecurityJsHelper') !== -1 || html.indexOf('__zp_stoken__') !== -1) return false;
      // 不是挑战页、也不是详情页：加载完就收，别白等 12 秒
      return d.readyState === 'complete';
    };
    const doc = await loadFrame(DETAIL_URL(id), frameReady, (d) => !!closedText(d));
    if (!doc) return { state: 'unknown', reason: 'iframe-timeout', viaIframe: true };
    const verdict = classifyCheck(doc, id);
    verdict.viaIframe = true;
    return verdict;
  }

  async function runValidate(tasks) {
    if (vstate.running) return { started: false, reason: '已有校验任务进行中' };
    if (state.running) return { started: false, reason: '补全 JD 正在跑，等它结束再校验' };
    if (!Array.isArray(tasks) || tasks.length === 0) return { started: false, reason: '没有需要校验的记录' };

    vstate.running = true;
    vstate.total = tasks.length;
    vstate.done = 0;
    vstate.alive = 0;
    vstate.closed = 0;
    vstate.unknown = 0;
    vstate.reasons = {};
    vstate.aborted = '';
    vstate.startedAt = Date.now();

    reportValidate({
      status: 'running',
      total: vstate.total,
      done: 0,
      alive: 0,
      closed: 0,
      unknown: 0,
      reasons: {},
      aborted: '',
      startedAt: vstate.startedAt
    }, `开始校验下架，共 ${vstate.total} 条`, null);

    let streak = 0;
    let processed = 0;
    let seq = 0;
    const pending = [];
    const flush = (nextStatus, note) => {
      const batch = pending.splice(0, pending.length);
      reportValidate({
        status: nextStatus || 'running',
        total: vstate.total,
        done: vstate.done,
        alive: vstate.alive,
        closed: vstate.closed,
        unknown: vstate.unknown,
        reasons: vstate.reasons,
        aborted: vstate.aborted
      }, note, batch);
    };

    for (const task of tasks) {
      if (!task || !task.id) continue;
      seq += 1;
      const verdict = await resolveCheck(String(task.id));
      processed += 1;
      vstate.done += 1;
      let note = '';

      if (verdict.state === 'closed') {
        vstate.closed += 1;
        streak = 0;
        pending.push({ id: String(task.id), state: 'closed', reason: verdict.reason || 'closed', at: Date.now() });
        note = `#${seq} 已下架 · ${task.title || task.id} · ${reasonLabel(verdict.reason || 'closed')}`;
      } else if (verdict.state === 'alive') {
        vstate.alive += 1;
        streak = 0;
        pending.push({ id: String(task.id), state: 'alive', at: Date.now(), hint: verdict.hint || '' });
      } else {
        vstate.unknown += 1;
        streak += 1;
        bumpVReason(verdict.reason || 'unknown');
        note = `#${seq} 未确认 · ${task.title || task.id} · ${reasonLabel(verdict.reason || 'unknown')}`;
      }

      const milestone = processed % 10 === 0 || processed === tasks.length;
      if (!note && milestone) {
        note = `校验进度 ${processed}/${tasks.length}（下架 ${vstate.closed} · 在招 ${vstate.alive} · 未确认 ${vstate.unknown}）`;
      }
      // 结果攒 5 条再落库：每次写整份 jobs 很贵（可能几 MB），状态变更时立即冲掉
      if (pending.length >= 5 || verdict.state !== 'alive' || milestone) flush('running', note);

      if (streak >= BREAKER_THRESHOLD) {
        vstate.aborted = verdict.reason || 'unknown';
        vstate.running = false;
        flush('aborted', `校验中断：连续 ${BREAKER_THRESHOLD} 次「${reasonLabel(vstate.aborted)}」，已确认下架 ${vstate.closed} 条，剩余记录未校验`);
        return {
          started: true,
          total: vstate.total,
          done: vstate.done,
          closed: vstate.closed,
          alive: vstate.alive,
          unknown: vstate.unknown,
          aborted: vstate.aborted
        };
      }

      if (processed < tasks.length) {
        await sleep(DELAY_MIN + Math.random() * (DELAY_MAX - DELAY_MIN));
        if (processed % COOLDOWN_EVERY === 0) {
          await sleep(COOLDOWN_MIN + Math.random() * (COOLDOWN_MAX - COOLDOWN_MIN));
        }
      }
    }

    vstate.running = false;
    const distribution = Object.keys(vstate.reasons)
      .map((code) => `${reasonLabel(code)}×${vstate.reasons[code]}`)
      .join('、');
    flush('done', `校验完成：在招 ${vstate.alive} 条，下架 ${vstate.closed} 条，未确认 ${vstate.unknown} 条${distribution ? '（' + distribution + '）' : ''}`);
    return {
      started: true,
      total: vstate.total,
      done: vstate.done,
      closed: vstate.closed,
      alive: vstate.alive,
      unknown: vstate.unknown,
      aborted: ''
    };
  }

  // ---------------- 公司简介：按 jobId 静默回捞 ----------------
  // v1.41 及以前是「读当前 BOSS 页」，于是必须先把人导航到那条岗位、读不到还要
  // 在后台开一个公司主页标签页——等于让用户替扩展做导航。这里改成按 id 自己取：
  //   详情页 HTML → 侧栏里的 /gongsi/ 链接 → 公司主页 HTML → 解析正文
  // 两跳都走 fetch，被风控时由屏外同源 iframe 跑挑战脚本（和批量补全同一套），
  // 不产生标签页、不抢焦点、不写 storage。人在哪一页都能点，包括列表页和数据页。
  const INTRO_ID_RE = /^[A-Za-z0-9_-]{6,80}$/;
  const COMPANY_SCOPE =
    '.company-info, .company-info-box, .company-detail, .company-detail-box,' +
    '[class*="company-intro"], [class*="companyIntroduce"], [class*="brand-intro"], [class*="company-info"]';
  const COMPANY_GONE_RE = /公司不存在|该企业已注销|页面不存在|你访问的页面不存在/;

  /**
   * 这个文档现在是什么状态。只管「能不能解析」和「是不是被拦」，
   * 具体内容是 CompanyIntro 的事，两边不重叠。
   * @returns {'ok'|'security'|'login'|'closed'}
   */
  function pageState(doc) {
    if (!doc) return 'ok';
    const title = (doc.title || '').trim();
    if (title.indexOf('请稍候') !== -1) return 'security';
    const html = doc.documentElement ? doc.documentElement.innerHTML.slice(0, 30000) : '';
    if (html.indexOf('SecurityJsHelper') !== -1 || html.indexOf('__zp_stoken__') !== -1) return 'security';
    if (/\/web\/user\//.test(html) && /登录|注册/.test((doc.body ? doc.body.textContent || '' : '').slice(0, 400))) return 'login';
    const body = doc.body ? doc.body.textContent || '' : '';
    if (isClosedDoc(doc) || COMPANY_GONE_RE.test(body)) return 'closed';
    return 'ok';
  }

  /**
   * 目标页是否已经可以交给 CompanyIntro 解析。
   * 公司主页没有稳定类名，所以除了区块选择器，还认「公司介绍/简介」这几个标题词——
   * 那是这页的固定文案，比类名耐改版。
   */
  function introReady(doc, kind) {
    if (!doc) return false;
    if (kind === 'company') {
      try {
        if (doc.querySelector(COMPANY_SCOPE)) return true;
      } catch (error) {
        // 选择器写坏了也只是少一条判据，继续看文案
      }
      const body = doc.body ? doc.body.textContent || '' : '';
      return /公司介绍|公司简介|企业介绍|企业简介/.test(body);
    }
    return looksLikeDetail(doc);
  }

  /** fetch 一个同源页面并解析成文档；失败带上原因，交给 loadDoc 决定要不要走 iframe */
  async function fetchDoc(url, kind) {
    try {
      const response = await fetch(url, { credentials: 'include' });
      // 详情页 404 是「岗位没了」；公司主页 404 是「拼出来的主页地址不存在」，不能混说
      if (response.status === 404) return { reason: kind === 'company' ? 'home-missing' : 'closed' };
      if (response.status === 403) return { reason: 'security' };
      if (response.status === 429) return { reason: 'rate-limit' };
      if (!response.ok) return { reason: 'http-' + response.status };

      const html = await response.text();
      if (!html || html.length < 200) return { reason: 'short' };

      const doc = new DOMParser().parseFromString(html, 'text/html');
      const state = pageState(doc);
      if (state !== 'ok') return { reason: state };
      if (!introReady(doc, kind)) return { reason: 'empty' };
      return { doc: doc };
    } catch (error) {
      return { reason: 'network' };
    }
  }

  /**
   * 取一个页面：先 fetch，被拦/拿到空壳再交给屏外 iframe 走真实导航。
   * @returns {{doc?: Document, reason?: string, viaIframe?: boolean}}
   */
  async function loadDoc(url, kind) {
    const first = await fetchDoc(url, kind);
    if (first.doc) return first;

    // 这些是「环境挡的」，换 iframe 有救；404/closed 这类终态不值得再等 12 秒
    const retryable = first.reason === 'security' || first.reason === 'login' ||
      first.reason === 'short' || first.reason === 'empty' || first.reason === 'rate-limit' ||
      first.reason === 'network';
    if (!retryable) return first;

    const doc = await loadFrame(url, (d) => introReady(d, kind), (d) => pageState(d) === 'closed');
    if (!doc) return { reason: 'iframe-timeout', viaIframe: true };
    if (introReady(doc, kind)) return { doc: doc, viaIframe: true };

    const state = pageState(doc);
    return { reason: state === 'ok' ? 'empty' : state, viaIframe: true };
  }

  /**
   * 回捞一条岗位的公司简介。
   *
   * 两跳是固定链路（详情页负责提供公司主页入口，主页才有长介绍）。
   * 详情页自己偶尔也带一段介绍，但常常是被截断的「查看更多」片段，
   * 所以只有主页没取到时才拿它兜底，并在结果里标明 from:'detail'。
   *
   * @param {string} rawId encryptJobId
   * @returns {Promise<{ok:boolean, page:'intro', jobId:string, intro?:string, chars?:number,
   *   company?:string, address?:string, homeUrl?:string, from?:'home'|'detail',
   *   reason?:string, viaIframe?:boolean, ms:number}>}
   */
  /**
   * 从详情页 HTML 里抽 encryptBrandId 拼公司主页地址。
   * 只认 BOSS 自己的加密串字符集；抽不到就返回 ''，不做任何猜测。
   */
  const BRAND_ID_RE = /encryptBrandId["']?\s*[:=]\s*["']([A-Za-z0-9_~=+%.-]{4,120})["']/;

  function brandHomeFromDoc(doc) {
    const html = doc && doc.documentElement ? doc.documentElement.innerHTML : '';
    if (!html) return '';
    const matched = html.match(BRAND_ID_RE);
    if (!matched || !matched[1]) return '';
    return 'https://www.zhipin.com/gongsi/' + matched[1] + '.html';
  }

  async function readIntroJob(rawId, rawCompany) {
    const started = Date.now();
    const id = String(rawId == null ? '' : rawId).trim();
    const hintCompany = String(rawCompany == null ? '' : rawCompany).trim().slice(0, 60);
    const answer = (extra) => Object.assign({ page: 'intro', jobId: id, ms: Date.now() - started }, extra);

    if (!INTRO_ID_RE.test(id)) return answer({ ok: false, reason: 'bad-id' });

    const detail = await loadDoc(DETAIL_URL(id), 'detail');
    const parsedDetail = detail.doc && typeof CompanyIntro !== 'undefined' && CompanyIntro.extract
      ? CompanyIntro.extract(detail.doc, hintCompany)
      : null;
    const detailIntro = parsedDetail && parsedDetail.intro ? parsedDetail.intro : '';
    let homeUrl = parsedDetail && parsedDetail.homeUrl ? parsedDetail.homeUrl : '';
    let homeVia = parsedDetail && parsedDetail.homeVia ? parsedDetail.homeVia : '';
    const homeLinks = parsedDetail && typeof parsedDetail.homeLinks === 'number' ? parsedDetail.homeLinks : 0;

    // 侧栏链接找不到时的第二手：BOSS 的详情页 HTML 里一般内嵌了 encryptBrandId，
    // 公司主页地址就是 /gongsi/<encryptBrandId>.html。拼出来的 URL 若 404 会报 home-missing，
    // 不会误当成别的页面。真机改版后侧栏可能根本没链接，这一手是主要退路。
    if (!homeUrl && detail.doc) {
      const brand = brandHomeFromDoc(detail.doc);
      if (brand) {
        homeUrl = brand;
        homeVia = 'brand';
      }
    }

    const base = {
      company: (parsedDetail && parsedDetail.company) || '',
      address: (parsedDetail && parsedDetail.address) || '',
      homeUrl: homeUrl,
      diag: `links=${homeLinks}${homeVia ? ';via=' + homeVia : ''}`
    };

    if (!homeUrl) {
      // 没有主页入口：详情页上要是有正文就先给出去，说清来源；否则老实报 no-home
      if (detailIntro) return answer(Object.assign({ ok: true, intro: detailIntro, chars: detailIntro.length, from: 'detail' }, base));
      return answer(Object.assign({ ok: false, reason: detail.reason || 'no-home', detail: base.diag }, base));
    }

    const home = await loadDoc(homeUrl, 'company');
    const parsedHome = home.doc && typeof CompanyIntro !== 'undefined' && CompanyIntro.extract
      ? CompanyIntro.extract(home.doc)
      : null;

    if (parsedHome && parsedHome.intro) {
      return answer({
        ok: true,
        intro: parsedHome.intro,
        chars: parsedHome.intro.length,
        company: parsedHome.company || base.company,
        address: parsedHome.address || base.address,
        homeUrl: homeUrl,
        homeVia: homeVia,
        from: 'home',
        // 任一跳被拦过就标出来：两跳各自可能走 iframe，不能只看第二跳
        viaIframe: !!(detail.viaIframe || home.viaIframe)
      });
    }

    if (detailIntro) {
      return answer(Object.assign({
        ok: true,
        intro: detailIntro,
        chars: detailIntro.length,
        from: 'detail',
        reason: 'home-empty',
        viaIframe: !!home.viaIframe,
        detail: base.diag + ';home=' + (home.reason || 'empty')
      }, base));
    }

    return answer(Object.assign({
      ok: false,
      reason: home.reason || 'empty',
      viaIframe: !!home.viaIframe,
      detail: base.diag + ';home=' + (home.reason || 'empty')
    }, base));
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

  /**
   * 找「您与该Boss已沟通过，是否就新职位…继续沟通」弹窗。
   * 点「立即沟通」时，如果这个 Boss 之前聊过（但投的是另一个岗位），BOSS 会弹这个框；
   * 不点「沟通新职位」，要么停在这一步，要么跳到聊天页后旧脚本已被销毁、队列永远等不到结果。
   */
  function findSwitchDialog() {
    let tip = null;
    const marks = Array.from(document.querySelectorAll('div, section, span, h3, p'));
    for (const el of marks) {
      if (!visible(el)) continue;
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length > 260) continue;
      if (text.indexOf('已沟通过') >= 0 && text.indexOf('新职位') >= 0 && text.indexOf('继续沟通') >= 0) {
        tip = el;
        break;
      }
    }
    if (!tip) return null;
    let okBtn = null;
    for (const el of Array.from(document.querySelectorAll('button, a, [role="button"]'))) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text === '沟通新职位' && visible(el)) { okBtn = el; break; }
    }
    if (!okBtn) {
      for (const el of Array.from(document.querySelectorAll('span, div'))) {
        if ((el.children || []).length) continue;
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (text === '沟通新职位' && visible(el)) { okBtn = el; break; }
      }
    }
    if (!okBtn) return null;
    return { box: tip, okBtn: okBtn, text: (tip.textContent || '').replace(/\s+/g, ' ').trim() };
  }

  // BOSS 拒绝发送时不会弹确认框，只在页面顶部飘一句提示。
  // 这类提示必须认出来：点了按钮却没有确认弹窗，如果一律记成「已发」，
  // 会把被拒的岗位算成联系过，后面再也不会重试。
  const QUOTA_WORDS = ['已达上限', '次数已用完', '操作太频繁', '稍后再试', '无法沟通', '沟通失败'];

  function findQuotaToast() {
    const nodes = document.querySelectorAll('div, span, p');
    for (const el of nodes) {
      const text = (el.textContent || '').trim();
      if (!text || text.length > 60) continue;
      if (!QUOTA_WORDS.some((word) => text.indexOf(word) >= 0)) continue;
      if (visible(el)) return text;
    }
    return '';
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

  /**
   * 派发一次完整的鼠标点击序列。
   *
   * 不用 element.click() 是因为它只发一个 click：没有 pointerdown/mousedown 这些前置动作，
   * 页面里任何「按下态」「防拖拽误触」的判断都会失真。补齐序列更接近一次真实点击。
   *
   * 必须清楚的是：这里面所有事件的 isTrusted 都是 false。
   * 脚本派发的事件永远拿不到可信标记——唯一例外是走 chrome.debugger 的
   * Input.dispatchMouseEvent，那个由浏览器输入管线生成，能拿到 true（代价是调试横幅）。
   */
  function dispatchClick(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
      view: window
    };
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', Object.assign({}, base, { buttons: 1 })));
      el.dispatchEvent(new MouseEvent('mousedown', Object.assign({}, base, { buttons: 1 })));
      el.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, base, { buttons: 0 })));
      el.dispatchEvent(new MouseEvent('mouseup', Object.assign({}, base, { buttons: 0 })));
      el.dispatchEvent(new MouseEvent('click', Object.assign({}, base, { buttons: 0 })));
      return true;
    } catch (error) {
      try {
        el.click();
        return true;
      } catch (inner) {
        return false;
      }
    }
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

    // 人喊停时，正在等的那次自动发送必须先取消：否则页面停在某条岗位上，
    // 倒计时到点照样把招呼发出去，暂停等于没暂停
    const halt = () => {
      if (cancelScheduled) cancelScheduled();
    };

    const skip = mk('跳过这条', '#ffb454', () => {
      halt();
      gwarn('人工干预 · 跳过这条（不会发送）');
      label.textContent = '已跳过，正在切下一条…';
      gpanel(gtag(batch) + ' · 已跳过 · 你在这条横幅上点了「跳过这条」');
      reportGreet({ jobId: jobId, status: 'skipped', reason: 'manual', taskId: batch.taskId });
    });
    const pause = mk('暂停', '#8b98a5', () => {
      halt();
      gwarn('人工干预 · 暂停本轮（取消本条自动发送）');
      label.textContent = '已暂停。回数据页可以继续。';
      gpanel(gtag(batch) + ' · 已暂停 · 本条取消，队列停在当前位置');
      reportGreet({ jobId: jobId, status: 'paused', reason: 'manual', taskId: batch.taskId });
    });
    const stop = mk('结束', '#ff6b6b', () => {
      halt();
      gwarn('人工干预 · 结束本轮');
      label.textContent = '已结束本轮。';
      gpanel(gtag(batch) + ' · 已结束 · 剩下的不发了');
      reportGreet({ jobId: jobId, status: 'stopped', reason: 'manual', taskId: batch.taskId });
    });

    tools.appendChild(skip);
    tools.appendChild(pause);
    tools.appendChild(stop);

    // 倒计时文案由 runImmediate 接管；默认先占个位，避免横幅右边空一块
    const hint = document.createElement('div');
    hint.style.cssText = 'flex:none;color:#8b98a5;font-size:12px;margin-right:4px';
    hint.textContent = '准备发送…';
    bannerHint = hint;
    // 新页面还清掉上一页残留的取消回调：它闭包里的 DOM 已经不在了，
    // 留着会让「跳过」误改新横幅的文案
    cancelScheduled = null;

    bar.appendChild(label);
    bar.appendChild(hint);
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
   * 等话真的发出去，再判定结果。
   * 沟通不幂等：记错成"已发"用户会以为投过了，记错成"没发"会导致重复骚扰，
   * 所以输入框没清空时不猜，直接问人。
   *
   * programmatic=true 是脚本自己点的发送键——那种情况没有可信的 click/keydown 事件
   * （脚本派发的事件 isTrusted=false，一路都会被页面忽略），只能靠输入框被清空来判定。
   */
  function watchSend(editor, sendBtn, onDone, programmatic, textPresent) {
    let settled = false;
    const leftText = textPresent || (() =>
      String(editor.value || '').trim() || (editor.textContent || '').trim());

    const finish = (status, reason) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('click', onClick, true);
      glog('输入框判定 = ' + status + (reason ? '/' + reason : ' · 输入框已清空') + '（这条文案由 BOSS 服务端发出，扩展没代发）');
      onDone(status, reason);
    };

    const askUser = () => {
      gwarn('发送后输入框仍有文字 → 无法判定，交给人工确认（15 秒不答按未发出算）');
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
        if (!leftText()) return finish('greeted', '');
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

    if (programmatic) {
      // 没有可信事件可挂，直接盯输入框：发出去了框架会清空它
      let waited = 0;
      const poll = setInterval(() => {
        if (settled) return clearInterval(poll);
        waited += 300;
        if (!leftText()) {
          clearInterval(poll);
          return finish('greeted', 'auto-send');
        }
        if (waited >= 9000) {
          clearInterval(poll);
          askUser();
        }
      }, 300);
      return;
    }

    document.addEventListener('keydown', onKey, true);
    document.addEventListener('click', onClick, true);
  }

  function currentJobId() {
    const matched = location.pathname.match(/job_detail\/([^/.?]+)/);
    return matched ? matched[1] : '';
  }

  // 跨页接力的活跃打招呼任务：点「立即沟通」可能整页跳到聊天页（同一位 Boss 换职位），
  // 旧详情页脚本会被销毁。把「扩展正在替谁发、发什么」落一份到 storage，
  // 新页面才能认出「已沟通过」弹窗并接着回传结果。5 分钟过期，避免残留。
  const GREET_ACTIVE_KEY = 'greetActive';
  const GREET_ACTIVE_TTL = 5 * 60 * 1000;

  function cleanActiveMap(map, now) {
    const out = map && typeof map === 'object' ? Object.assign({}, map) : {};
    const t = now || Date.now();
    for (const key of Object.keys(out)) {
      if (!out[key] || t - (out[key].at || 0) > GREET_ACTIVE_TTL) delete out[key];
    }
    return out;
  }

  async function markGreetActive(entry) {
    if (!entry || !entry.jobId) return;
    try {
      const st = await chrome.storage.local.get(GREET_ACTIVE_KEY);
      const map = cleanActiveMap(st && st[GREET_ACTIVE_KEY]);
      map[entry.jobId] = Object.assign({}, entry, { at: Date.now() });
      await chrome.storage.local.set({ [GREET_ACTIVE_KEY]: map });
    } catch (error) {
      // 写不进去只会影响换页后的接力，不影响当前页流程
    }
  }

  async function clearGreetActive(jobId) {
    const id = String(jobId || '');
    if (!id) return;
    try {
      const st = await chrome.storage.local.get(GREET_ACTIVE_KEY);
      const raw = st && st[GREET_ACTIVE_KEY];
      if (!raw || typeof raw !== 'object' || !raw[id]) return;
      const map = cleanActiveMap(raw);
      delete map[id];
      await chrome.storage.local.set({ [GREET_ACTIVE_KEY]: map });
    } catch (error) {
      // 清不掉也有过期兜底
    }
  }

  // 结果回传只在这里落一次：单条/批量、详情页/聊天页都汇到 report。
  function makeGreetReport(jobId, batch) {
    const tag = gtag(batch || null);
    return function report(status, reason, sent) {
      gpanel(tag + ' · ' + gresult(status, reason, sent));
      clearGreetActive(jobId);
      if (batch) {
        glog('回传后台 · ' + status + (reason ? '/' + reason : '') + ' · 游标前进到下一条');
        reportGreet({
          jobId: jobId,
          status: status,
          reason: reason || '',
          sent: sent || '',
          taskId: batch.taskId
        });
        return;
      }
      if (status !== 'greeted' || !jobId) {
        glog('不记「已联系」· status=' + status + (reason ? '/' + reason : '') + '（单条只在真发出后落库）');
        return;
      }
      try {
        const reply = chrome.runtime.sendMessage({
          action: 'greetDone',
          jobId: jobId,
          sent: sent || '',
          unverified: reason === 'unverified',
          hold: reason === 'unverified' || reason === 'preset-mismatch'
        });
        glog('回传后台 greetDone · ' + (sent ? '「' + gcut(sent, 40) + '」' : '未读到正文') +
          (reason ? ' · reason=' + reason : ''));
        if (reply && reply.then) {
          reply.then((res) => {
            if (res && res.success) {
              glog('已记「已联系」· ' + (reason === 'unverified'
                ? '没抓到确认，列表标黄待核对'
                : reason === 'preset-mismatch'
                  ? '内容与话术不一致，列表标绿（去 BOSS 改预设语）'
                  : '已确认，列表标绿'));
            } else {
              gwarn('记账失败 · ' + ((res && res.reason) || '后台无响应'));
            }
          }).catch(() => gwarn('记账失败 · 后台未响应'));
        }
      } catch (error) {
        gwarn('记账失败 · ' + (error && error.message ? error.message : error));
      }
    };
  }

  // 当前会话里「我」发出的消息按文本计数。弹窗点「沟通新职位」后 BOSS 若自动发了招呼语，
  // 会话里会多出一条己方消息；按计数比较能兼容列表整体重渲染。
  function outgoingTextsOfChat() {
    const counts = new Map();
    let record = null;
    try { record = document.querySelector('.chat-record'); } catch (error) { record = null; }
    if (!record) return counts;
    let items = [];
    try { items = Array.from(record.querySelectorAll('.message-item')); } catch (error) { items = []; }
    for (const item of items) {
      const cls = String(item.className || '');
      const mine = cls.indexOf('item-myself') !== -1 || !!item.querySelector('.item-myself');
      if (!mine) continue;
      let node = null;
      try { node = item.querySelector('.message-content .text') || item.querySelector('.text'); } catch (error) { node = null; }
      const text = chatText(node || item);
      if (!text) continue;
      counts.set(text, (counts.get(text) || 0) + 1);
    }
    return counts;
  }

  // 聊天页等「同一位 Boss 已沟通过」弹窗出现，匹配到活跃任务后接管。
  let switchWatchStarted = false;
  async function watchSwitchFromChat() {
    if (switchWatchStarted) return;
    switchWatchStarted = true;
    let map = null;
    try {
      const st = await chrome.storage.local.get(GREET_ACTIVE_KEY);
      map = st && st[GREET_ACTIVE_KEY];
    } catch (error) {
      map = null;
    }
    const cleaned = cleanActiveMap(map);
    const entries = Object.keys(cleaned).map((k) => cleaned[k]).filter((e) => e && e.jobId);
    if (!entries.length) {
      switchWatchStarted = false;
      return;
    }
    const norm = (str) => String(str || '').replace(/[\s()（）\-—_·•【】\[\]]+/g, '').toLowerCase();
    const pick = (text) => {
      const nt = norm(text);
      const hit = entries.find((e) => e.title && nt.indexOf(norm(e.title)) >= 0);
      if (hit) return hit;
      // 标题没匹配上时，只有一条活跃任务才认，避免误点别的弹窗
      return entries.length === 1 ? entries[0] : null;
    };
    const deadline = Date.now() + 20000;
    glog('聊天页等待「同一位 Boss 换职位」弹窗 · 活跃任务 ' + entries.length + ' 条');
    const timer = setInterval(() => {
      if (Date.now() > deadline) {
        clearInterval(timer);
        switchWatchStarted = false;
        return;
      }
      const dlg = findSwitchDialog();
      if (!dlg) return;
      const entry = pick(dlg.text);
      if (!entry) return;
      clearInterval(timer);
      switchWatchStarted = false;
      runSwitchFromChat(dlg, entry);
    }, 300);
  }

  // 已经跳到聊天页后的接管：点「沟通新职位」，再看 BOSS 是自动发了招呼语、
  // 弹了「已向BOSS发送消息」确认框，还是切换后给了输入框（那就由扩展填话术并发送）。
  function runSwitchFromChat(dlg, entry) {
    const jobId = String(entry.jobId || (entry.batch && entry.batch.jobId) || '');
    if (!jobId) return;
    const batch = entry.batch && typeof entry.batch === 'object' ? entry.batch : null;
    const task = {
      text: entry.text || '',
      closeOnDone: !!entry.closeOnDone,
      company: entry.company || '',
      title: entry.title || '',
      batch: batch
    };
    const tag = gtag(batch);
    const who = gcut(entry.company || '', 18);
    if (batch) batchBanner(batch, jobId);
    const report = makeGreetReport(jobId, batch);
    const before = outgoingTextsOfChat();
    glog('命中「已沟通过，是否就新职位继续沟通」弹窗 · 新职位「' + (entry.title || '') + '」→ 自动点「沟通新职位」');
    gpanel(tag + (who ? ' · ' + who : '') + ' · 同一位 Boss 已沟通过 → 自动点「沟通新职位」');
    overlay('ok', '同一位 Boss，已点「沟通新职位」', '更换沟通职位会通知 Boss，正在确认这条招呼是否发出…', '');

    let settled = false;
    let observer = null;
    let timer = null;
    const clickedAt = Date.now();
    const stop = () => {
      if (observer) { try { observer.disconnect(); } catch (error) { /* ignore */ } observer = null; }
      if (timer) { clearInterval(timer); timer = null; }
    };
    const finish = (status, reason, sent) => {
      if (settled) return;
      settled = true;
      stop();
      report(status, reason, sent);
    };
    const inspect = () => {
      if (settled) return;
      const dialog = findSentDialog();
      if (dialog) {
        const sent = dialog.text || '';
        glog('命中信号 = 「已向BOSS发送消息」弹窗' + (sent ? ' · 正文「' + gcut(sent, 40) + '」' : ' · 但正文为空'));
        setTimeout(() => closeDialog(dialog.box), 1200);
        overlay('ok', '已发出', 'BOSS 已发送「' + (sent || '预设招呼语').slice(0, 60) + '」。', '');
        if (task.text && sent && !sameText(task.text, sent)) return finish('greeted', 'preset-mismatch', sent);
        return finish('greeted', 'auto-preset', sent);
      }
      // 点完「沟通新职位」后会话里新增了己方消息：BOSS 已就新职位发出招呼语
      const nowCounts = outgoingTextsOfChat();
      for (const [text, count] of nowCounts) {
        if (count > (before.get(text) || 0)) {
          glog('命中信号 = 会话里新增己方消息「' + gcut(text, 40) + '」');
          overlay('ok', '已发出', 'BOSS 已就新职位发出「' + text.slice(0, 60) + '」。', '');
          if (task.text && !sameText(task.text, text)) return finish('greeted', 'preset-mismatch', text);
          return finish('greeted', 'switch-sent', text);
        }
      }
      // 留 1.8 秒给 BOSS 切换职位上下文：旧会话本来就有输入框，立刻填会发错上下文
      if (Date.now() - clickedAt > 1800 && !findSwitchDialog()) {
        const editor = findEditor();
        if (editor) {
          glog('命中信号 = 切换职位后出现聊天输入框 → 填话术并自动发送');
          settled = true;
          stop();
          finishWithEditor(editor, task, report, true);
        }
      }
    };
    try {
      observer = new MutationObserver(inspect);
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    } catch (error) {
      observer = null;
    }
    timer = setInterval(inspect, 350);
    dispatchClick(dlg.okBtn);
    setTimeout(() => {
      if (settled) return;
      const quota = findQuotaToast();
      if (quota) {
        gwarn('BOSS 拒了这一条 · 页面提示「' + gcut(quota, 40) + '」');
        overlay('warn', 'BOSS 拒了这一条', quota, '');
        return finish('failed', 'quota');
      }
      gwarn('点「沟通新职位」后 15 秒没等到发送信号 → 记「待确认」');
      overlay('warn', '已切换职位，但没抓到发送确认', '先去【消息】里看一眼这条有没有发出去，列表会标黄待确认。', '');
      finish('greeted', 'unverified');
    }, 15000);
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
      tasks = stored && stored.greetTasks && typeof stored.greetTasks === 'object' ? stored.greetTasks : {};
    } catch (error) {
      if (isChatPage()) watchSwitchFromChat();
      return;
    }
    if (!tasks) tasks = {};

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
    if (!task) {
      // 已经跳到聊天页（同一位 Boss 换职位）：等弹窗出现并接管
      if (isChatPage()) watchSwitchFromChat();
      return;
    }

    // 批量任务会带 batch 元信息：用它画顶部进度条，并把结果回报给后台推进游标
    const batch = task.batch && typeof task.batch === 'object' ? task.batch : null;
    const jobId = batch ? String(batch.jobId || id) : String(id || '');
    await markGreetActive({
      jobId: jobId,
      text: task.text || '',
      company: (batch && batch.company) || task.company || '',
      title: (batch && batch.title) || task.title || '',
      closeOnDone: !!task.closeOnDone,
      batch: batch
    });
    if (batch) batchBanner(batch, jobId);

    // 单条与批量都代点。差别只剩「等多久才点」：
    //   单条 = 人在数据页主动点的，意图明确，立刻点；
    //   批量 = 连续自动发送，必须让页面先停一段随机时间，
    //          否则「详情页请求 → 打招呼请求」的时间差整齐得一眼就看出来。
    // dwellOf 里有随机兜底，只能算一次——算两次就会「打印 27s、实际停 41s」。
    const auto = true;
    const dwell = batch ? dwellOf(batch) : 0;
    const tag = gtag(batch);
    const who = gcut((batch && batch.company) || task.company || '', 18);

    glog(
      (batch
        ? '──── 批量 ' + (batch.index || '?') + '/' + (batch.total || '?') + ' · ' + (batch.company || '未知公司') + ' · ' + (batch.title || '')
        : '──── 单条打招呼 · ' + location.pathname) +
        ' · jobId=' + jobId + ' · 话术 ' + String(task.text || '').length + ' 字'
    );

    const button = await waitFor(findChatButton, 10000);
    if (!button) {
      gwarn('未找到沟通按钮，本条放弃 · reason=no-button（页面可能改版）');
      gpanel(tag + (who ? ' · ' + who : '') + ' · 失败 · 没找到「立即沟通」按钮');
      overlay('warn', '没找到「立即沟通」按钮', '页面可能改版了。话术已复制，手动贴进聊天框即可。', '复制话术', () =>
        copyText(task.text)
      );
      clearGreetActive(jobId);
      if (batch) reportGreet({ jobId: jobId, status: 'failed', reason: 'no-button', taskId: batch.taskId });
      return;
    }

    // 第一行：详情页已就绪。批量还得把「这条让我等多久」写出来——
    // 人看到 30 秒没动静时，得能从日志里确认「是在等，不是卡住了」
    gpanel(
      tag + (who ? ' · ' + who : '') + ' · 详情页已就绪，' +
        (dwell > 0 ? '停留 ' + gsec(dwell) + ' 后自动发送' : '立即自动发送')
    );

    const report = makeGreetReport(jobId, batch);

    // 按钮文案决定 BOSS 接下来做什么，这不能猜：
    // 「立即沟通」= 服务端直接发出预设招呼语，不打开输入框；
    // 「继续沟通」= 打开聊天面板，才有输入框可填。两者动作完全相反。
    const label = (button.textContent || '').trim();
    glog('找到按钮「' + label + '」· ' + (label === '立即沟通' || label === '打招呼'
      ? '走「立即沟通」，' + (dwell > 0 ? '停留 ' + gsec(dwell) + ' 后自动发送' : '立即发送（单条不等）')
      : '已有会话，走填话术'));
    if (label === '立即沟通' || label === '打招呼') {
      runImmediate(button, task, report, dwell);
      return;
    }

    // 已有会话：点开聊天面板填话术。这一步只是开面板、不产生对外消息，
    // 代点没有风控含义；发送那一步才由 auto 决定代不代。
    button.click();
    const editor = await waitFor(findEditor, 10000);
    if (!editor) {
      gwarn('聊天输入框 10 秒未出现 · reason=no-editor（可能被安全验证拦了）');
      overlay('warn', '聊天框没打开', '可能被安全验证拦了，或新版把聊天开在了新标签页。话术已复制。', '复制话术', () =>
        copyText(task.text)
      );
      report('failed', 'no-editor');
      return;
    }
    finishWithEditor(editor, task, report, auto);
  }

  // 把话术填进聊天框。auto=true 时连发送键也一起点，结果仍由 watchSend 核实。
  function finishWithEditor(editor, task, report, auto) {
    fillEditor(editor, task.text);
    const filled = String(editor.value || '').trim() || (editor.textContent || '').trim();
    const textPresent = () => String(editor.value || '').trim() || (editor.textContent || '').trim();

    if (!filled) {
      // 填不进去就别假装发了：直接交回给人，否则 watchSend 会把空输入框判成「已发送」
      gwarn('话术没填进输入框（BOSS 不认脚本写入）→ 交回人工');
      overlay('warn', '话术没填进去', 'BOSS 的输入框不认脚本写入。手动写一句再发，这里会继续帮你核实。', '复制话术', () =>
        copyText(task.text)
      );
      watchSend(editor, findSendButton(), (status, reason) => report(status, reason), false, textPresent);
      return;
    }
    glog('话术已填入输入框（' + filled.length + ' 字）');

    if (!auto) {
      const send = findSendButton();
      glog('等人按 Enter 或点发送键');
      highlight(send);
      overlay(
        'ok',
        '话术已填好',
        send ? '检查一下措辞，按 Enter 或点绿色高亮的发送键。' : '检查一下措辞，按 Enter 发送。',
        ''
      );
      watchSend(editor, send, (status, reason) => report(status, reason), false, textPresent);
      return;
    }

    glog('自动点发送键（700ms 后，等它亮起来）');
    overlay(
      'ok',
      '话术已填好，正在发送',
      '发送键可能要零点几秒才亮起来，这里会自动点它。' + (task.closeOnDone ? '发出后本页自动关闭。' : ''),
      ''
    );
    setTimeout(() => {
      if (settledEditor(editor)) {
        glog('点发送前发现输入框已空 → 认为已发出去');
        return;
      }
      const send = findSendButton();
      if (send) {
        highlight(send);
        try {
          send.click();
        } catch (error) {
          gwarn('点发送键失败 · ' + (error && error.message ? error.message : error) + '，改为只等输入框清空');
        }
      } else {
        gwarn('没找到发送键，只能靠输入框是否清空来判定');
      }
      watchSend(editor, send, (status, reason) => report(status, reason), true, textPresent);
    }, 700);
  }

  // 输入框为空说明话术根本没落进去，这时自动发送没有意义
  function settledEditor(editor) {
    const left = String(editor.value || '').trim() || (editor.textContent || '').trim();
    return !left;
  }

  /**
   * 批量自动发送：这条在详情页停多久再点「立即沟通」。
   *
   * 秒数由后台按条算好塞进 batch.dwellMs（每条都不一样，随机区间在后台配）。
   * 缺这个字段时退回默认区间，不返回 0——秒点是最不需要掩盖的特征，
   * 一个「忘了传参」就退化成秒点太不值。
   */
  const DWELL_MIN = 18000;
  const DWELL_MAX = 45000;
  function dwellOf(batch) {
    const ms = Number(batch && batch.dwellMs);
    if (Number.isFinite(ms) && ms >= 0) return ms;
    return Math.round(DWELL_MIN + Math.random() * (DWELL_MAX - DWELL_MIN));
  }

  // 顶部横幅的倒计时文案与「取消本次自动发送」入口，由 runImmediate 接管。
  // 暂停 / 跳过 / 结束时必须先取消排期，否则页面会停在那条岗位上、
  // 倒计时到点照样把招呼发出去——人已经喊停了，消息还是出去了。
  let bannerHint = null;
  let cancelScheduled = null;

  /**
   * 处理「立即沟通」这一步。单条与批量都代点，区别只在点击时机：
   *   单条 → 立刻点（人在数据页主动点的，一次点击对应一次发送）
   *   批量 → 先随机停留 dwell 毫秒再点（把「详情页请求 → 打招呼请求」的时间差打散）
   * 倒计时期间按空格仍然可以提前发：自动是默认，人想插队也随时能插。
   *
   * 判定不能只盯确认弹窗：弹窗会自己超时消失、文案也随版本改，
   * 只认它就会出现「消息已经发出去、扩展以为没发」——然后重复骚扰同一家 HR。
   * 所以这里并四个信号，任意一个成立都算已发。
   */
  function runImmediate(button, task, report, dwell) {
    let settled = false;
    let begun = false;
    let ticker = null;
    let glowTimer = null;
    let observer = null;
    let countdownTimer = null;
    // 必须在 stopWatch 之前声明：单条（dwell=0）根本不会走到倒计时那段，
    // 用 const 在后面定义会被 stopWatch 提前引用，触发 TDZ 报错，
    // 结果就是「按钮点了、浮层也提示了，但 report 没执行」——消息发了却不记账。
    let cancelWait = null;
    // 数据页上的暂停/结束不经过这个页面，只能靠任务状态变化得知
    let taskWatch = null;
    // 同一位 Boss 换职位时的二次确认框只代点一次
    let switchClicked = false;
    let silenceTimer = null;
    const batchId = task.batch && task.batch.taskId ? String(task.batch.taskId) : '';
    const startedId = currentJobId();
    const startLabel = (button.textContent || '').trim();
    // 面板日志的前缀与这条任务绑定（runImmediate 里也要用，单独算一次）
    const tag = gtag(task.batch || null);
    // 代点发生的时刻：给「按钮文案变化」这个信号设一个静默期（详见 inspect）
    let clickedAt = Date.now();

    const stopWatch = () => {
      document.removeEventListener('click', onMouse, true);
      document.removeEventListener('keydown', onKey, true);
      if (ticker) clearInterval(ticker);
      if (glowTimer) clearInterval(glowTimer);
      if (observer) observer.disconnect();
      if (countdownTimer) clearInterval(countdownTimer);
      if (silenceTimer) clearTimeout(silenceTimer);
      if (cancelScheduled === cancelWait) cancelScheduled = null;
      if (taskWatch) {
        chrome.storage.onChanged.removeListener(taskWatch);
        taskWatch = null;
      }
      ticker = null;
      glowTimer = null;
      observer = null;
      countdownTimer = null;
      silenceTimer = null;
    };

    const finish = (status, reason, sent) => {
      if (settled) return;
      settled = true;
      stopWatch();
      // 结果统一在这里落一条：不管走哪路信号，控制台都能看到「最终判成了什么、凭什么」
      const cost = begun ? ' · 点击后 ' + gsec(Date.now() - clickedAt) : '';
      if (status === 'greeted') {
        glog('结果 = 已发出 · 依据=' + (reason || '输入框已清空') + cost +
          (sent ? ' · 实际发出「' + gcut(sent, 40) + '」' : ' · 未读到正文'));
      } else {
        gwarn('结果 = ' + status + ' · reason=' + (reason || '无') + cost);
      }
      report(status, reason, sent);
    };

    // 顺序即可信度：弹窗正文 > 按钮翻成「继续沟通」> 聊天框打开 > 整页跳走
    const inspect = () => {
      if (settled) return;

      // 同一 Boss 之前聊过、但投的是另一个岗位：BOSS 会先弹这个框。
      // 不点「沟通新职位」这条就停住了，所以由扩展代点一次，再继续等后续信号。
      const sw = findSwitchDialog();
      if (sw) {
        if (!switchClicked) {
          switchClicked = true;
          glog('命中「已沟通过，是否就新职位继续沟通」弹窗 → 自动点「沟通新职位」');
          gpanel(tag + ' · 同一位 Boss 已沟通过 → 自动点「沟通新职位」');
          overlay('ok', '同一位 Boss，已点「沟通新职位」', '更换沟通职位会通知 Boss，正在确认这条招呼是否发出…', '');
          clickedAt = Date.now();
          dispatchClick(sw.okBtn);
          armSilence(15000);
        }
        return;
      }

      const dialog = findSentDialog();
      if (dialog) {
        const sent = dialog.text || '';
        glog('命中信号 = 「已向BOSS发送消息」弹窗' + (sent ? ' · 正文「' + gcut(sent, 40) + '」' : ' · 但正文为空'));
        // 先让用户看清发出去的是什么，再替他关掉弹窗（关弹窗不涉及任何对外动作）
        setTimeout(() => closeDialog(dialog.box), 1200);
        if (task.text && sent && !sameText(task.text, sent)) {
          gwarn('实际发出的是 BOSS 预设语，与配的话术不一致');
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

      // 按钮翻成「继续沟通」= 会话已建立 = 招呼语已在服务端发出。
      // 这个信号比弹窗稳（弹窗会被关掉，按钮文案会一直在），但必须给它让路：
      // BOSS 点完可能立刻改按钮文案，若当场采信就永远读不到弹窗里的实际话术。
      // 所以点击后 1.5 秒内不认这个信号，先等弹窗。
      const label = (button.textContent || '').trim();
      if (Date.now() - clickedAt > 1500 && label && label !== startLabel && /继续沟通|已沟通|沟通中/.test(label)) {
        glog('命中信号 = 按钮翻成「' + label + '」');
        // 这条路径没有弹窗正文可读，但结论是确定的：按钮变了 = 会话已建立 = 已发出。
        // 必须给一句反馈，否则用户看到的就是「点了没反应」。
        overlay('ok', '已发出', 'BOSS 已把按钮改成「继续沟通」，说明招呼语已经发出去了。', '');
        return finish('greeted', 'btn-changed');
      }

      const editor = findEditor();
      if (editor) {
        glog('命中信号 = 聊天输入框出现 → 转填话术');
        settled = true;
        stopWatch();
        finishWithEditor(editor, task, (status, reason, sent) => report(status, reason, sent), auto);
        return;
      }

      // 走了聊天页说明会话已建立，消息已经发出去了
      if (currentJobId() !== startedId) {
        glog('命中信号 = 页面跳转到聊天页（会话已建立）');
        finish('greeted', 'navigated');
      }
    };

    // 开始观察。way 表示「谁按下去的」：
    //   auto  = 单条，扩展自己点
    //   timer = 批量，倒计时到点，扩展自己点
    //   key   = 批量，人按了空格/回车，扩展照他的意思点
    //   mouse = 人自己点的，扩展只围观
    // 四者共用同一套判定，差别只在谁触发。
    const WAY_NAME = { auto: '自动 · 单条立即', timer: '自动 · 倒计时到点', key: '键盘提前', mouse: '人工点击' };
    // 侧边栏那一行用更短的写法：面板窄，一行太长会被截掉尾巴
    const WAY_SHORT = { auto: '自动（单条立即）', timer: '自动（倒计时到点）', key: '你按空格提前', mouse: '你自己点的' };
    // 迟迟等不到任何信号时兜底记「待确认」；点了「沟通新职位」会重置成 15 秒
    function armSilence(ms) {
      if (silenceTimer) clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        if (settled) return;
        const quota = findQuotaToast();
        if (quota) {
          gwarn('BOSS 拒了这一条 · 页面提示「' + gcut(quota, 40) + '」');
          overlay('warn', 'BOSS 拒了这一条', quota, '');
          return finish('failed', 'quota');
        }
        gwarn('点击后 ' + Math.round(ms / 1000) + ' 秒没等到任何信号（无弹窗 / 按钮未变 / 无输入框 / 未跳转）→ 记「待确认」');
        overlay(
          'warn',
          '点了但没抓到确认',
          'BOSS 没弹确认框，先记为「待确认」。去【消息】里看一眼这条到底发出去没有。',
          ''
        );
        finish('greeted', 'unverified');
      }, ms);
    }

    function begin(way) {
      // begun 防重复：倒计时到点会自动调一次，人在这之前按了空格又会调一次，
      // 没有这个门就会连点两下——那是最容易被看成脚本的行为
      if (settled || begun) return;
      begun = true;
      document.removeEventListener('click', onMouse, true);
      document.removeEventListener('keydown', onKey, true);
      clickedAt = Date.now();

      glog('点击「' + startLabel + '」· 触发=' + (WAY_NAME[way] || way) + (way === 'mouse' ? ' · 扩展只围观，不代点' : ' · 事件 isTrusted=false'));
      // 第二行：真按下去了。人从侧边栏该看到「谁按的」——自动就写自动，
      // 自己按空格就写键盘，别让两者看起来一样（否则「到底代没代点」说不清）
      gpanel(tag + ' · ' + (way === 'mouse'
        ? '你自己点了「' + startLabel + '」，扩展只负责核实'
        : '已点「' + startLabel + '」· ' + (WAY_SHORT[way] || way)));

      // observer 负责第一时间，轮询负责兜底：有的弹窗异步渲染后原地替换，
      // 单靠 observer 只看得到最终态，会漏掉中间出现的标题。
      try {
        observer = new MutationObserver(inspect);
        observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      } catch (error) {
        observer = null;
      }
      ticker = setInterval(inspect, 400);

      if (way !== 'mouse') {
        overlay(
          'ok',
          '已替你点下',
          '发出后这里会显示 BOSS 实际发出的那句。' + (task.closeOnDone ? '本页随后会自动关闭。' : ''),
          ''
        );
        dispatchClick(button);
      }

      // 12 秒没有任何可见结果：先查是不是被 BOSS 拒了。查不出就记「待确认」，
      // 宁可标黄让人去看一眼，也不要静默丢掉——丢掉就会重复骚扰。
      armSilence(12000);
    }

    function onMouse(event) {
      const target = event.target;
      if (target !== button && !button.contains(target)) return;
      begin('mouse');
    }

    // 批量模式：手不用离开键盘。空格或回车发这一条；焦点在输入框里时不抢，
    // 否则用户想在页面搜索框里打个空格都会被拦掉。
    function onKey(event) {
      if (settled) return;
      if (event.key !== ' ' && event.key !== 'Enter') return;
      const target = event.target;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || ''))) return;
      event.preventDefault();
      event.stopPropagation();
      begin('key');
    }

    highlight(button);
    // 高亮 8 秒会褪色，用户可能要想一会儿，逐次补亮（最多 5 次）
    let glow = 0;
    glowTimer = setInterval(() => {
      if (settled || glow >= 5) return clearInterval(glowTimer);
      glow += 1;
      highlight(button);
    }, 6000);

    // 现在单条和批量都会自动点，差别只在「等多久」：
    //   dwell = 0（单条）→ 立刻点；
    //   dwell > 0（批量）→ 先在页面上停一会儿，倒计时显示在顶部横幅。
    // 两种情况下都挂着空格/点击监听：人可以随时插队，不用等倒计时。
    document.addEventListener('click', onMouse, true);
    document.addEventListener('keydown', onKey, true);

    const wait = Math.max(0, Number(dwell) || 0);
    if (wait < 800) {
      overlay('ok', '正在替你点', '发出后这里会显示 BOSS 实际发出的那句。' + (task.closeOnDone ? '本页随后会自动关闭。' : ''), '');
      // 让点击排在当前渲染帧之后，免得和页面自己的挂载抢同一个 tick
      setTimeout(() => begin('auto'), 350);
      return;
    }

    // 批量：按这一条自己的随机时长停一会儿。停的这段时间是有用的——
    // 服务端比对的就是「详情页请求」到「打招呼请求」的间隔，秒点等于自报身份。
    const until = Date.now() + wait;
    glog('停留 ' + gsec(wait) + ' 后自动发送 · 期间按空格/回车可提前，横幅上可跳过或暂停');
    const paintHint = () => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      if (!bannerHint) return;
      bannerHint.textContent = left > 0 ? left + ' 秒后自动发送 · 空格可提前' : '正在发送…';
    };
    cancelWait = () => {
      if (countdownTimer) clearInterval(countdownTimer);
      countdownTimer = null;
      if (cancelScheduled === cancelWait) cancelScheduled = null;
      // 取消意味着人喊停了（跳过 / 暂停 / 结束），这条不能再自动发出去
      settled = true;
      stopWatch();
      gwarn('已取消自动发送 · 本条不会再发出去');
      if (bannerHint) bannerHint.textContent = '已取消自动发送';
    };
    const startNow = () => {
      if (countdownTimer) clearInterval(countdownTimer);
      countdownTimer = null;
      if (cancelScheduled === cancelWait) cancelScheduled = null;
      glog('倒计时结束 · 开始发送（已停 ' + gsec(wait) + '）');
      begin('timer');
    };
    cancelScheduled = cancelWait;

    // 数据页点「暂停 / 结束 / 放弃」不会经过这个页面，页面自己不会知道。
    // 少了这条监听，暂停之后倒计时照样走完、消息照样发出去，等于没暂停。
    if (batchId) {
      taskWatch = (changes) => {
        if (!changes.applyTask || !changes.applyTask.newValue) return;
        const t = changes.applyTask.newValue;
        if (t.id && String(t.id) !== batchId) return cancelWait();
        if (t.status === 'paused' || t.status === 'done' || t.status === 'idle') return cancelWait();
      };
      chrome.storage.onChanged.addListener(taskWatch);
    }

    paintHint();
    overlay(
      'ok',
      '这条先看一会儿',
      '稍后自动发送（约 ' + Math.round(wait / 1000) + ' 秒）。想提前就按空格，或直接点绿色高亮的按钮。',
      ''
    );

    // 用「到点判断」而不是纯 setTimeout：后台标签页会把定时器节流到 1 秒一次，
    // 单靠 setTimeout 在切走窗口后会拖慢很多，这里每次 tick 都对一次时间。
    let lastMark = -1;
    countdownTimer = setInterval(() => {
      if (settled) return;
      if (Date.now() >= until) return startNow();
      // 每 5 秒留一条即可，逐秒打印会把控制台刷满
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      if (left > 0 && left % 5 === 0 && left !== lastMark) {
        lastMark = left;
        glog('倒计时 ' + left + 's');
      }
      paintHint();
    }, 500);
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

  // ---------------- 新消息提醒：监听 BOSS 聊天页 ----------------
  // 聊天页是 /web/geek/chat（旧地址 /web/chat/index 也认）。只读 DOM、不碰接口：
  //   会话列表（.friend-content）里每一行的未读数 / 最后预览变化，
  //   以及当前打开会话（.chat-record .message-item.item-friend）新增的对方消息。
  // 首次扫描只建立基线（历史未读不补弹，但未读总数会写进角标）；之后有变化才上报。
  // 选择器来自真站实测（2026-05）：.chat-user / .friend-content / .badge-count /
  // .friend-content-warp / .chat-record / .message-item.item-friend|.item-myself /
  // .message-content .text。页面改版时这里抽不到行，options 页会显示扫描诊断行。
  const CHAT_PATH_RE = /^\/web\/(?:geek\/)?chat(?:\/|$)/;

  function isChatPage() {
    return CHAT_PATH_RE.test(location.pathname);
  }

  function chatNorm(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  }

  function chatText(el) {
    if (!el) return '';
    return chatNorm(el.innerText != null ? el.innerText : el.textContent);
  }

  function chatUnreadOf(row) {
    let max = 0;
    let nodes = [];
    try {
      nodes = row.querySelectorAll('[class*="badge"],[class*="unread"],[class*="count"],[class*="num"]');
    } catch (error) {
      nodes = [];
    }
    for (const node of nodes) {
      const cls = String(node.className || '');
      if (cls.indexOf('friend-content') !== -1) continue;
      const text = chatNorm(node.textContent);
      if (/^\d{1,3}\+?$/.test(text)) {
        const n = Math.min(999, Number(text.replace('+', '')));
        if (n > max) max = n;
        continue;
      }
      // 红点样式没有数字：只在 class 明说 badge/unread 时按 1 条算
      if (!text && /(badge|unread)/i.test(cls)) max = Math.max(max, 1);
    }
    return max;
  }

  function chatNameOf(row) {
    let nodes = [];
    try {
      nodes = row.querySelectorAll('[class*="name"]');
    } catch (error) {
      nodes = [];
    }
    for (const node of nodes) {
      const cls = String(node.className || '');
      if (/company|brand|boss/i.test(cls)) continue;
      const text = chatText(node);
      if (!text || text.length > 24) continue;
      if (/^\d{2,}$/.test(text)) continue;
      if (typeof ChatWatch !== 'undefined' && ChatWatch.isTimeLike(text)) continue;
      return text;
    }
    // 兜底：整行逐行文本里找第一个既不是时间、也不是纯数字、也不是公司名的短行
    const lines = String(row.innerText || row.textContent || '').split(/\n+/).map(chatNorm).filter(Boolean);
    for (const line of lines) {
      if (line.length > 24) continue;
      if (/^\d{1,4}\+?$/.test(line)) continue;
      if (typeof ChatWatch !== 'undefined' && ChatWatch.isTimeLike(line)) continue;
      return line;
    }
    return '';
  }

  function chatCompanyOf(row) {
    let node = null;
    try {
      node = row.querySelector('[class*="company"],[class*="brand"]');
    } catch (error) {
      node = null;
    }
    const text = chatText(node);
    return text.length > 40 ? text.slice(0, 40) : text;
  }

  const CHAT_PREVIEW_SELECTORS = [
    '.last-message', '.last-msg', '.latest-message', '.message-text', '.message-content', '.msg-text', '.msg-content',
    '[class*="last-message"]', '[class*="last-msg"]', '[class*="message"]', '[class*="msg"]',
    '.preview', '[class*="preview"]', '.desc', '[class*="desc"]',
    '.text', '[class*="text"]', '.content', '[class*="content"]'
  ];

  function chatPreviewOf(row, name, company) {
    for (const selector of CHAT_PREVIEW_SELECTORS) {
      let nodes = [];
      try {
        nodes = row.querySelectorAll(selector);
      } catch (error) {
        nodes = [];
      }
      for (const node of nodes) {
        const cls = String(node.className || '');
        if (/friend-content/.test(cls)) continue;
        if (/badge|unread|count|name|time/i.test(cls)) continue;
        const text = chatText(node);
        if (!text || text === name || text === company) continue;
        if (typeof ChatWatch !== 'undefined' && ChatWatch.isTimeLike(text)) continue;
        return text.slice(0, 200);
      }
    }
    // 结构兜底：把整行文本里姓名/公司/时间/未读数字去掉，取剩下的最后一行
    const unread = chatUnreadOf(row);
    const lines = String(row.innerText || row.textContent || '').split(/\n+/).map(chatNorm).filter(Boolean);
    const keep = lines.filter((line) => {
      if (!line || line === name || line === company) return false;
      if (typeof ChatWatch !== 'undefined' && ChatWatch.isTimeLike(line)) return false;
      if (unread > 0 && line === String(unread)) return false;
      return true;
    });
    return keep.length ? keep[keep.length - 1].slice(0, 200) : '';
  }

  function snapshotChatRows() {
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll('.friend-content'));
      if (nodes.length === 0) nodes = Array.from(document.querySelectorAll('[class*="friend-content"]'));
    } catch (error) {
      nodes = [];
    }
    const rows = [];
    const used = new Set();
    for (const node of nodes) {
      const name = chatNameOf(node);
      const company = chatCompanyOf(node);
      const preview = chatPreviewOf(node, name, company);
      const unread = chatUnreadOf(node);
      if (!name && !preview) continue;
      const base = (name || preview).slice(0, 30) + '|' + company;
      let key = base;
      let n = 2;
      while (used.has(key)) {
        key = base + '#' + n;
        n++;
      }
      used.add(key);
      rows.push({ key: key, name: name || 'BOSS 联系人', company: company, preview: preview, unread: unread });
    }
    return rows;
  }

  // 当前打开的会话：只认对方发来的消息（.item-friend），自己发出的（.item-myself）不算。
  function snapshotOpenChat() {
    let record = null;
    try {
      record = document.querySelector('.chat-record');
    } catch (error) {
      record = null;
    }
    if (!record) return null;
    let name = '';
    try {
      const nameNode = document.querySelector('.conversation-main .name-box .name, .conversation-main .base-name, .conversation-main .name-box, .conversation-main .name');
      name = chatText(nameNode);
    } catch (error) {
      name = '';
    }
    name = name.slice(0, 30);
    if (!name) name = '当前会话';
    let items = [];
    try {
      items = Array.from(record.querySelectorAll('.message-item'));
    } catch (error) {
      items = [];
    }
    let count = 0;
    let last = '';
    for (const item of items) {
      const cls = String(item.className || '');
      const isMine = cls.indexOf('item-myself') !== -1 || !!item.querySelector('.item-myself');
      const isFriend = cls.indexOf('item-friend') !== -1 || !!item.querySelector('.item-friend');
      if (isMine || !isFriend) continue;
      count++;
      let textNode = null;
      try {
        textNode = item.querySelector('.message-content .text') || item.querySelector('.text');
      } catch (error) {
        textNode = null;
      }
      const text = chatText(textNode || item);
      if (text) last = text.slice(0, 200);
    }
    return { name: name, count: count, last: last };
  }

  const chatWatch = {
    started: false,
    observer: null,
    debounce: 0,
    interval: 0,
    rows: null,
    known: null,
    settleUntil: 0,
    open: null,
    lastKey: '',
    lastSentAt: 0,
    lastScanAt: 0
  };

  function sendChatScan(events, rows, diag) {
    try {
      chrome.runtime.sendMessage({
        action: 'chatScan',
        events: events || [],
        total: typeof ChatWatch !== 'undefined' ? ChatWatch.sumUnread(rows || []) : 0,
        diag: diag
      }, () => { void chrome.runtime.lastError; });
    } catch (error) {
      /* 后台暂时不在也不影响页面 */
    }
  }

  function scanChat(force) {
    if (!isChatPage() || typeof ChatWatch === 'undefined') return;
    const now = Date.now();
    chatWatch.lastScanAt = now;
    const rows = snapshotChatRows();
    const events = [];
    let baseline = false;
    if (!chatWatch.known) {
      if (rows.length > 0) {
        // 首屏：整批判为基线，并给 5 秒稳定期吸收首屏分批渲染/懒加载出来的历史未读
        chatWatch.known = ChatWatch.diffKnown(null, rows, { silent: true }).known;
        chatWatch.settleUntil = now + 5000;
        baseline = true;
      }
    } else {
      const settling = now < chatWatch.settleUntil;
      const result = ChatWatch.diffKnown(chatWatch.known, rows, { silent: settling });
      chatWatch.known = result.known;
      chatWatch.rows = rows;
      if (!settling) {
        for (const ev of result.events) events.push(ev);
      }
    }

    const open = snapshotOpenChat();
    if (!open) {
      chatWatch.open = null;
    } else if (!chatWatch.open || chatWatch.open.name !== open.name) {
      // 首次打开 / 切换会话：只重置基线，不把历史消息当新消息
      chatWatch.open = open;
    } else if (open.count > chatWatch.open.count && open.last) {
      const delta = open.count - chatWatch.open.count;
      if (now >= chatWatch.settleUntil) {
        events.push({
          key: 'open|' + open.name,
          name: open.name,
          company: '',
          preview: open.last,
          unread: Math.max(1, delta),
          delta: Math.max(1, delta),
          reason: 'open',
          source: 'open'
        });
      }
      chatWatch.open = open;
    } else {
      chatWatch.open = open;
    }

    const total = ChatWatch.sumUnread(rows);
    const sample = rows.slice(0, 3).map((row) => ({
      name: row.name,
      company: row.company,
      preview: row.preview.slice(0, 40),
      unread: row.unread
    }));
    const diag = { path: location.pathname, rows: rows.length, unread: total, sample: sample };
    const diagKey = JSON.stringify(diag);
    const due = force || baseline || events.length > 0 || diagKey !== chatWatch.lastKey || now - chatWatch.lastSentAt > 15000;
    if (!due) return;
    chatWatch.lastKey = diagKey;
    chatWatch.lastSentAt = now;
    sendChatScan(events, rows, diag);
  }

  // 关键：聊天页通常被放在后台标签长期挂着，Chrome 会节流后台页的 setTimeout
  // （隐藏 5 分钟后甚至拖到每分钟一次）。通知不能押在定时器上：
  // 距上次扫描超过 500ms 的变更直接同步扫（MutationObserver 回调本来就是成批的），
  // 噪声密集时才用定时器把后续变更合并到 450ms 后。
  function scheduleChatScan() {
    if (Date.now() - chatWatch.lastScanAt >= 500) {
      // 即使上一次挂的定时器还被节流着，也不让它拦住这次及时扫描
      if (chatWatch.debounce) {
        clearTimeout(chatWatch.debounce);
        chatWatch.debounce = 0;
      }
      scanChat(false);
      return;
    }
    if (chatWatch.debounce) return;
    chatWatch.debounce = setTimeout(() => {
      chatWatch.debounce = 0;
      scanChat(false);
    }, 450);
  }

  function startChatWatch() {
    if (chatWatch.started || !isChatPage() || typeof ChatWatch === 'undefined') return;
    chatWatch.started = true;
    try {
      chatWatch.observer = new MutationObserver(scheduleChatScan);
      chatWatch.observer.observe(document.documentElement || document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['class']
      });
    } catch (error) {
      /* 观察失败还有 4 秒兜底轮询 */
    }
    chatWatch.interval = setInterval(() => scanChat(false), 4000);
    scanChat(true);
    glog('新消息监听已启动 · ' + location.pathname);
  }

  // 点击通知后打开对应会话：按与快照相同的 key / 姓名找到列表行并点击
  function openChatByKey(key, name) {
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll('.friend-content'));
    } catch (error) {
      nodes = [];
    }
    for (const node of nodes) {
      const rowName = chatNameOf(node);
      const company = chatCompanyOf(node);
      const preview = chatPreviewOf(node, rowName, company);
      const rowKey = (rowName || preview).slice(0, 30) + '|' + company;
      if ((key && rowKey === key) || (name && rowName === name)) {
        try {
          node.click();
        } catch (error) {
          /* ignore */
        }
        return true;
      }
    }
    return false;
  }

  // ---- 竞争力分析（wapi 代理）----
  // 数据页（chrome-extension://）没有 BOSS 的登录态，所有请求都在当前 BOSS 页面上下文里发：
  // 同源 fetch 自动带 cookie，再按网页版 axios 拦截器的要求补 X-Requested-With / token / zp_token。
  let tokenWaiters = [];
  window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || !data.__bzpCollector || data.type !== 'token') return;
    const waiters = tokenWaiters;
    tokenWaiters = [];
    waiters.forEach((fn) => {
      try { fn(String(data.token || '')); } catch (error) { /* ignore */ }
    });
  });

  // 隔离世界读不到 window._PAGE，向主世界的 interceptor.js 要 token（800ms 超时按空处理）
  function readPageToken() {
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        resolve(String(value || ''));
      };
      tokenWaiters.push(finish);
      try {
        window.postMessage({ __bzpCollector: true, type: 'getToken' }, '*');
      } catch (error) {
        finish('');
      }
      setTimeout(() => finish(''), 800);
    });
  }

  function readCookieValue(name) {
    try {
      const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
      return m ? decodeURIComponent(m[1]) : '';
    } catch (error) {
      return '';
    }
  }

  function wapiHeaders(token) {
    const headers = { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json, text/plain, */*' };
    const t = String(token || '').split('|')[0];
    if (t) headers.token = t;
    const bst = readCookieValue('bst');
    if (bst) headers.zp_token = bst;
    return headers;
  }

  function buildQuery(params) {
    return Object.keys(params || {})
      .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
      .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k])))
      .join('&');
  }

  // BOSS 风控常见表现：403/429、或返回登录/安全验证 HTML 而不是 JSON。
  // 识别到时给错误打 risk 标记，批量分析据此立刻停止后续，不再继续消耗请求。
  async function wapiJson(url, options) {
    const res = await fetch(url, options);
    const status = res.status;
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (error) {
      data = null;
    }
    if (status === 401 || status === 403 || status === 429) {
      const err = new Error(`BOSS 拒绝请求（HTTP ${status}），可能触发风控或登录已失效`);
      err.risk = true;
      throw err;
    }
    if (!data) {
      const risky = res.redirected || /验证|安全验证|passport|captcha|security-check/i.test(text.slice(0, 1500));
      const err = new Error(risky ? 'BOSS 返回登录/验证页面，可能触发风控或登录已失效' : `BOSS 返回了非 JSON 响应（HTTP ${status}）`);
      err.risk = risky;
      throw err;
    }
    return data;
  }

  async function wapiGet(path, params, token) {
    const query = Object.assign({}, params || {}, { _: Date.now() });
    const url = path + (path.indexOf('?') >= 0 ? '&' : '?') + buildQuery(query);
    return wapiJson(url, { credentials: 'include', headers: wapiHeaders(token) });
  }

  async function wapiPostForm(path, form, token) {
    return wapiJson(path, {
      method: 'POST',
      credentials: 'include',
      headers: Object.assign({}, wapiHeaders(token), { 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: buildQuery(form)
    });
  }

  async function competitiveCall(step, payload) {
    const token = await readPageToken();
    const data = payload && typeof payload === 'object' ? payload : {};
    if (step === 'status') {
      const vipResp = await wapiGet('/wapi/zpitem/geek/vip/info', {}, token);
      let myItemResp = null;
      try {
        myItemResp = await wapiGet('/wapi/zpitem/web/geek/getMyItem', {}, token);
      } catch (error) {
        myItemResp = null;
      }
      let itemInfo = null;
      try {
        itemInfo = typeof Competitive !== 'undefined' && Competitive.findCompetitiveItem
          ? Competitive.findCompetitiveItem(myItemResp)
          : null;
      } catch (error) {
        itemInfo = null;
      }
      let statResp = null;
      if (itemInfo && itemInfo.encryptItemType) {
        try {
          statResp = await wapiGet('/wapi/zpitem/web/userItem/myitem/statistics.json', { encryptItemType: itemInfo.encryptItemType }, token);
        } catch (error) {
          statResp = null;
        }
      }
      return { ok: true, vipResp: vipResp, myItemResp: myItemResp, statResp: statResp };
    }
    if (step === 'jobs') {
      const jobResp = await wapiGet('/wapi/zpitem/web/competitive/selectJob.json', { page: data.page || 1 }, token);
      return { ok: true, jobResp: jobResp };
    }
    if (step === 'report') {
      // 只读已分析过的报告（不调 use、不扣次数），用于刷新旧记录或校准展示口径
      const params = { encryptJobId: data.encryptJobId || '' };
      if (data.encryptExpectId) params.encryptExpectId = data.encryptExpectId;
      const reportResp = await wapiGet('/wapi/zpitem/web/competitive/report.json', params, token);
      return { ok: true, reportResp: reportResp };
    }
    if (step === 'run') {
      // 扣次数：每次分析消耗 1 次竞争分析器道具
      const useResp = await wapiPostForm('/wapi/zpitem/web/competitive/use', {
        encryptUserItemId: data.encryptUserItemId || '',
        encryptJobId: data.encryptJobId || ''
      }, token);
      let reportResp = null;
      if (useResp && Number(useResp.code) === 0) {
        try {
          const params = { encryptJobId: data.encryptJobId || '' };
          if (data.encryptExpectId) params.encryptExpectId = data.encryptExpectId;
          reportResp = await wapiGet('/wapi/zpitem/web/competitive/report.json', params, token);
        } catch (error) {
          reportResp = null;
        }
      }
      return { ok: true, useResp: useResp, reportResp: reportResp };
    }
    return { ok: false, reason: '不支持的步骤：' + String(step || '') };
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
      if (vstate.running) {
        sendResponse({ started: false, reason: '下架校验正在进行，等它跑完再补全' });
        return false;
      }
      // 立刻回执，进度靠 progress 轮询
      runBackfill(message.tasks).catch(() => {
        state.running = false;
      });
      sendResponse({ started: true, total: (message.tasks || []).length });
      return false;
    }

    // 下架校验：按 jobId 逐条复查「还在不在招」，结果通过 validateProgress 回写
    if (action === 'validate') {
      if (vstate.running) {
        sendResponse({ started: false, reason: '已有校验任务进行中' });
        return false;
      }
      if (state.running) {
        sendResponse({ started: false, reason: '补全 JD 正在跑，等它结束再校验' });
        return false;
      }
      runValidate(message.tasks || []).catch(() => {
        vstate.running = false;
      });
      sendResponse({ started: true, total: (message.tasks || []).length });
      return false;
    }

    if (action === 'progress') {
      sendResponse({ ok: true, backfill: state });
      return false;
    }

    // 按 jobId 静默回捞公司简介（v1.42 侧栏主路径）。
    // 与当前页无关：人在列表页、数据页都能点，扩展自己去取两次 HTML。
    // 异步回答，所以要 return true 让消息通道等着。
    if (action === 'introFetch') {
      readIntroJob(message.jobId, message.company).then((reply) => sendResponse(reply)).catch((error) => {
        gwarn('公司简介回捞失败', error && error.message ? error.message : String(error));
        sendResponse({ ok: false, page: 'intro', jobId: String(message.jobId || ''), reason: 'network', ms: 0 });
      });
      return true;
    }

    // 只读公司简介：从当前页现抓，既不写 storage 也不回写 job。
    // 侧栏弹完即弃，所以这里连缓存都不做——BOSS 同一岗位的介绍也可能变。
    // 两种页面都答：岗位页（回答 homeUrl 供再抓）+ 公司主页 /gongsi/（回答正文）
    if (action === 'companyIntro') {
      const parsed = typeof CompanyIntro !== 'undefined' && CompanyIntro.extract
        ? CompanyIntro.extract(document)
        : { ok: false, intro: '', address: '', chars: 0, source: 'none', homeUrl: '' };

      // 公司主页没有 jobId，用路径判断：/gongsi/<id>.html 和页面上
      // 「推荐公司」的链接形状一样，所以还要有正文或地址才算数
      if (/^\/gongsi\/[^/]+\.html/.test(location.pathname)) {
        sendResponse(Object.assign({ page: 'company', jobId: '', title: document.title || '' }, parsed));
        return false;
      }

      const jobId = currentJobId();
      if (!jobId) {
        sendResponse({ ok: false, page: 'detail', reason: 'not-detail', jobId: '' });
        return false;
      }
      sendResponse(Object.assign({ page: 'detail', jobId: jobId, title: document.title || '' }, parsed));
      return false;
    }

    // 通知被点击：后台把聊天页切回前台后，让这里点开对应会话
    if (action === 'chatOpen') {
      sendResponse({ ok: openChatByKey(message.key || '', message.name || '') });
      return false;
    }

    // 竞争力分析：数据页通过当前 BOSS 标签页发 wapi 请求（status / jobs / run）
    if (action === 'competitiveCall') {
      competitiveCall(message.step, message.payload)
        .then((reply) => sendResponse(reply))
        .catch((error) => sendResponse({
          ok: false,
          risk: !!(error && error.risk),
          error: String((error && error.message) || error)
        }));
      return true;
    }

    // 诊断用：options 页 / 测试脚本问当前页是不是聊天页、扫到几行
    if (action === 'chatPing') {
      const rows = isChatPage() ? snapshotChatRows() : [];
      sendResponse({ ok: true, chatPage: isChatPage(), path: location.pathname, rows: rows.length, sample: rows.slice(0, 3) });
      return false;
    }

    return false;
  });

  // 打招呼任务要早执行：人已经在等聊天框出现
  setTimeout(maybeGreet, 600);

  // 聊天页在 document_idle 时可能还没渲染出会话列表，监听器一开始就挂上（观察器会等节点出现）。
  // BOSS 站内偶尔有 SPA 式切页（不整页刷新），所以额外每 3 秒检查一次路径，进了聊天页再启动。
  if (isChatPage()) startChatWatch();
  setInterval(() => {
    if (!chatWatch.started && isChatPage()) startChatWatch();
  }, 3000);
})();
