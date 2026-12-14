/**
 * company-intro.js — 从 BOSS 岗位页里把「公司介绍」抠出来
 *
 * 只做一次性的读取，没有存储、没有网络：拿到文本交给侧栏弹窗，关掉就没了。
 * 之所以单独成文件而不是塞进 content.js：这段是纯 DOM 解析，用真浏览器能直接测
 * （见 dev/e2e-company-intro.js），而 content.js 那一坨采集逻辑跑起来要登录态。
 *
 * BOSS 的公司介绍没有稳定的类名可用，改版比 JD 那块更频繁，所以走「按标题找 + 兜底」：
 *   1. 先找文本恰好是「公司介绍 / 公司简介 / 企业介绍」这类标题的元素；
 *   2. 从标题往上找它的容器，取容器文本（减掉标题本身），够长就认；
 *   3. 找不到标题，就在公司区块里找「有句末标点、够长」的最长文本块——
 *      档案短句（行业/规模/融资）没有句号，不会被误当成简介。
 *
 * 拿不到就老实返回 ok:false，让面板说「这页没写公司介绍」，不要编。
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CompanyIntro = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HEAD_RE = /^(公司介绍|公司简介|企业介绍|企业简介|关于我们|公司信息|企业信息)$/;
  const SENT_RE = /[。！？；]/;
  const MIN_LEN = 40;
  const MAX_LEN = 3000;

  // 公司信息可能出现的容器。按「越具体越靠前」排，取前若干个即可
  const SCOPE_SELECTORS = [
    '.sider-company',
    '.company-info',
    '.company-info-box',
    '[class*="company-detail"]',
    '[class*="company-intro"]',
    '[class*="companyIntroduce"]',
    '[class*="brand-intro"]',
    '[class*="brandIntroduce"]',
    '[class*="company"]'
  ];

  const ADDR_RE = /(?:公司地址|工作地址|办公地址|地址)[：:]\s*([^\n|]{4,60})/;
  // 只用「公司卡片里」的名字。详情页上裸的 .company-name 常命中「推荐公司」，
  // 抓错了会让面板把同一家判成两家
  const NAME_SELECTORS = [
    '.sider-company .company-name',
    '.company-info .company-name',
    // 公司主页（/gongsi/）的结构和详情页侧栏不同，名字在这几个位置
    '.company-info-box .company-name',
    '.company-detail .company-name',
    'h1.company-name'
  ];
  const NOISE_RE = /^(查看更多|展开|收起|更多|详情|公司介绍|公司简介)$/;

  // 公司主页链接：只在岗位侧栏的公司卡片里找。裸的 a[href*="/gongsi/"]
  // 会命中「相似公司 / 推荐公司」，点开抓到的就是别人家的介绍
  const HOME_SELECTORS = [
    '.sider-company a[href*="/gongsi/"]',
    '.company-info a[href*="/gongsi/"]',
    '.company-info-box a[href*="/gongsi/"]'
  ];
  const HOME_PATH_RE = /^\/gongsi\/[A-Za-z0-9_-]+\.html$/;

  // 公司主页顶上就是「行业：互联网 规模：20-99人」这类档案行，
  // 按标题定位时会一起被兜进正文，读起来像正文开头突然报户口
  const PROFILE_LINE_RE = /^(行业|公司行业|公司规模|规模|融资阶段|融资|人数|公司地址|地址)[：:]/;

  function normalize(text) {
    return String(text == null ? '' : text)
      .replace(/\r/g, '')
      .replace(/[ \t\u00a0\u3000]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
      .trim();
  }

  function textOf(el) {
    return el && el.textContent ? normalize(el.textContent) : '';
  }

  /** querySelectorAll 是 NodeList，这里统一成数组并去重 */
  function pick(doc, selectors, limit) {
    const out = [];
    const seen = new Set();
    for (const selector of selectors) {
      let list;
      try {
        list = doc.querySelectorAll(selector);
      } catch (error) {
        continue;
      }
      if (!list) continue;
      for (const el of list) {
        if (seen.has(el)) continue;
        seen.add(el);
        out.push(el);
        if (limit && out.length >= limit) return out;
      }
    }
    return out;
  }

  /** 找「公司介绍」这类标题元素 */
  function findTitle(scopes) {
    for (const scope of scopes) {
      const candidates = pick(scope, ['h1', 'h2', 'h3', 'h4', 'h5', 'dt', 'strong', 'b', 'span', 'p', 'div'], 400);
      for (const el of candidates) {
        const text = textOf(el);
        // 标题很短，太长的一定是整块容器（那里面也会出现"公司介绍"四个字）
        if (text && text.length <= 10 && HEAD_RE.test(text)) return el;
      }
    }
    return null;
  }

  /** 从标题往上找容器，取比标题多出来的正文 */
  function textAfterTitle(titleEl) {
    const title = textOf(titleEl);

    // 先看标题后面的兄弟节点：多数版式是「<h3>公司介绍</h3><div>正文</div>」，
    // 取最长的那一段。直接拿父容器会连公司名、行业、规模一起兜进来，
    // 而 textContent 拼接后没有换行，事后按行剥离档案是不可能的
    let sibling = titleEl.nextElementSibling;
    let fromSibling = '';
    while (sibling) {
      const text = textOf(sibling);
      if (text.length > fromSibling.length) fromSibling = text;
      sibling = sibling.nextElementSibling;
    }
    // 「查看更多」这类按钮也是兄弟，但只有几个字，不会盖过正文
    if (fromSibling.length >= MIN_LEN) return fromSibling;

    let node = titleEl;
    for (let depth = 0; depth < 4 && node; depth++) {
      const parent = node.parentElement;
      if (!parent) break;
      const full = textOf(parent);
      // 只在开头出现的那一次算标题，正文里若也提到"公司介绍"要留着
      const body = normalize(full.indexOf(title) === 0 ? full.slice(title.length) : full.replace(title, ''));
      if (body.length >= MIN_LEN) return body;
      node = parent;
    }
    return '';
  }

  /** 块里是否还有块级子孙：有就说明它是容器，整块取会把档案短句一起粘进来 */
  function isLeaf(el) {
    return typeof el.querySelector === 'function' ? !el.querySelector('p, div, section, article') : true;
  }

  const PROFILE_LABEL_RE = /(行业|规模|人数|融资|阶段)[：:]/;

  /**
   * 兜底：公司区块里最长的、像段落的文本块。
   * 先只看叶子块——容器（.company-info 那种）的 textContent 会把
   * 「行业：互联网 规模：1000人」和正文粘成一段，长度更长会被误判成简介。
   * 叶子块都没有合格结果时，才放宽到容器，并且排除带档案标签的。
   */
  function longestParagraph(scopes) {
    const candidates = [];
    for (const scope of scopes) {
      for (const el of pick(scope, ['p', 'section', 'article', 'div', 'span'], 800)) {
        const text = textOf(el);
        if (text.length < MIN_LEN || text.length > MAX_LEN) continue;
        // 档案短句没有句末标点，用这个把"行业：互联网 规模：1000人"挡在外面
        if (!SENT_RE.test(text)) continue;
        candidates.push({ text: text, leaf: isLeaf(el) });
      }
    }

    let best = '';
    for (const item of candidates) {
      if (item.leaf && item.text.length > best.length) best = item.text;
    }
    if (best) return best;

    for (const item of candidates) {
      if (PROFILE_LABEL_RE.test(item.text)) continue;
      if (item.text.length > best.length) best = item.text;
    }
    return best;
  }

  function findAddress(scopes) {
    for (const scope of scopes) {
      const matched = textOf(scope).match(ADDR_RE);
      if (matched && matched[1]) {
        return matched[1].replace(/[，,；;]\s*$/, '').trim();
      }
    }
    return '';
  }

  /** 页面上的公司名：用来核对「你看的这个岗位」和「被读出来的公司」是不是同一家 */
  function findCompany(doc, scopes) {
    for (const scope of scopes) {
      for (const el of pick(scope, NAME_SELECTORS, 4)) {
        const text = textOf(el);
        if (text && text.length <= 40) return text;
      }
    }
    // 退到文档级：BOSS 的公司名也常挂在 JSON-LD 里，但这里只做校验用，
    // 抓不到就返回空，面板会退回 job.company，不值得为它多写一套解析
    return '';
  }

  /** 去掉尾部「查看更多」这类按钮文字、档案行和连续空行 */
  function cleanIntro(text) {
    const lines = normalize(text)
      // textContent 不分行，标题和按钮文字常常粘在正文首尾，先按位置剥掉
      .replace(/^\s*(公司介绍|公司简介|企业介绍|企业简介)[：:]\s*/, '')
      .replace(/\s*(查看更多|展开全部|收起|更多)\s*$/, '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !NOISE_RE.test(line))
      // 只剥「短档案行」：正文里偶尔出现「规模：」开头的长句子要留着
      .filter((line) => !(line.length <= 20 && PROFILE_LINE_RE.test(line)));
    return lines.join('\n').slice(0, MAX_LEN);
  }

  /**
   * 岗位页侧栏公司卡片里的公司主页链接。
   * 只认 /gongsi/<id>.html 这一种路径，query 和 hash 一律丢掉——
   * 那些是 BOSS 的来源跟踪参数，带进新标签页没有意义
   * @param {Document} doc
   * @returns {string} 绝对 URL，找不到或形态不合法返回 ''
   */
  function extractHomeUrl(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return '';
    for (const selector of HOME_SELECTORS) {
      let list;
      try {
        list = doc.querySelectorAll(selector);
      } catch (error) {
        continue;
      }
      for (const el of list || []) {
        const href = el && typeof el.getAttribute === 'function' ? el.getAttribute('href') || '' : '';
        if (!href) continue;
        let url;
        try {
          url = new URL(href, 'https://www.zhipin.com/');
        } catch (error) {
          continue;
        }
        if (url.hostname !== 'www.zhipin.com') continue;
        if (!HOME_PATH_RE.test(url.pathname)) continue;
        return url.origin + url.pathname;
      }
    }
    return '';
  }

  /**
   * @param {Document} doc 岗位页文档
   * @returns {{ok:boolean, intro:string, address:string, chars:number, source:string}}
   *   source: 'title' 靠标题定位 / 'block' 靠最长段落兜底 / 'none' 没找到
   */
  function extract(doc) {
    const empty = { ok: false, intro: '', address: '', company: '', chars: 0, source: 'none', homeUrl: '' };
    if (!doc || typeof doc.querySelectorAll !== 'function') return empty;

    const scopes = pick(doc, SCOPE_SELECTORS, 12);
    // 公司区块都没匹配到时，最坏也得在整页里找一次
    const pools = scopes.length ? scopes : [doc.body || doc];

    const title = findTitle(pools);
    let intro = title ? textAfterTitle(title) : '';
    let source = intro ? 'title' : 'none';

    if (intro.length < MIN_LEN) {
      const block = longestParagraph(pools);
      if (block) {
        intro = block;
        source = 'block';
      } else {
        intro = '';
        source = 'none';
      }
    }

    const cleaned = cleanIntro(intro);
    const address = findAddress(pools);
    const company = findCompany(doc, scopes.length ? scopes : [doc.body || doc]);
    return {
      ok: !!cleaned || !!address,
      intro: cleaned,
      address: address,
      company: company,
      chars: cleaned.length,
      source: cleaned ? source : 'none',
      homeUrl: extractHomeUrl(doc)
    };
  }

  return {
    extract: extract,
    extractHomeUrl: extractHomeUrl,
    _normalize: normalize,
    _cleanIntro: cleanIntro,
    _HEAD_RE: HEAD_RE
  };
});
