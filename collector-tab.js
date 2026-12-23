// 「把任务交给哪个 BOSS 标签页」的选择与投递（纯逻辑，chrome API 由调用方传入）。
//
// 为什么单独抽出来：以前后台只挑一个标签页直接 sendMessage，挑中的那个恰好是
// 扩展更新前打开的旧页面（内容脚本已和扩展断开）或停在安全验证页时，消息直接抛错，
// 用户只看到「页面未就绪，请刷新 BOSS 页面」，但就算刷新也未必有用——
// 其实旁边还有别的 BOSS 标签页能用，或者补注入一份内容脚本就能继续跑。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CollectorTab = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const ZHIPIN_PREFIX = 'https://www.zhipin.com/';
  // 安全验证 / 跳转中转页：内容脚本可能活着，但同源 fetch 一定被拦，不能拿来跑任务
  const GATE_RE = /\/web\/passport\/zp\/(?:security|verify)\.html|[?&]_security_check=/;
  // 内容脚本 + 它依赖的解析模块（content.js 里会用到 CompanyIntro / ChatWatch / Competitive）
  const SCRIPTS = ['company-intro.js', 'chat-watch.js', 'competitive.js', 'content.js'];
  const MAIN_SCRIPTS = ['interceptor.js'];

  function isGate(url) {
    return GATE_RE.test(String(url || ''));
  }

  /**
   * 给可用的 BOSS 标签页排序：跑过任务的 → 当前活动页 → 最近访问的。
   * 纯函数，便于单测。
   *
   * @param {object[]} tabs chrome.tabs.Tab 列表（已过滤掉非 BOSS 页）
   * @param {number[]} [lastIds] 上次跑任务用过的 tabId，优先复用
   * @returns {object[]} 新数组，不修改入参
   */
  function sortTabs(tabs, lastIds) {
    const last = Array.isArray(lastIds) ? lastIds.filter((id) => id != null) : [];
    const rank = (tab) => {
      if (last.indexOf(tab.id) !== -1) return 0;
      if (tab.active) return 1;
      return 2;
    };
    return (Array.isArray(tabs) ? tabs : []).slice().sort((a, b) => {
      const d = rank(a) - rank(b);
      if (d !== 0) return d;
      return (b.lastAccessed || 0) - (a.lastAccessed || 0);
    });
  }

  /**
   * 扫描当前窗口里的 BOSS 标签页，分成可用列表和验证页数量。
   *
   * @param {object} chrome chrome 扩展 API
   * @param {number[]} [lastIds]
   * @returns {Promise<{tabs:object[], gates:number}>}
   */
  async function scan(chrome, lastIds) {
    let raw = [];
    try {
      raw = await chrome.tabs.query({});
    } catch (error) {
      return { tabs: [], gates: 0 };
    }
    const usable = [];
    let gates = 0;
    for (const tab of Array.isArray(raw) ? raw : []) {
      if (!tab || tab.id == null || tab.discarded) continue;
      if (typeof tab.url !== 'string' || tab.url.indexOf(ZHIPIN_PREFIX) !== 0) continue;
      if (isGate(tab.url)) {
        gates += 1;
        continue;
      }
      usable.push(tab);
    }
    return { tabs: sortTabs(usable, lastIds), gates: gates };
  }

  function errText(error) {
    return String((error && error.message) || error || '');
  }

  /**
   * 扩展重载/更新后，旧标签页里的内容脚本已经和扩展断开。
   * 用 chrome.scripting 补注入一份再重试；content.js 顶部有守卫，不会重复挂监听。
   *
   * @param {object} chrome
   * @param {number} tabId
   * @returns {Promise<boolean>} 是否注入成功
   */
  async function ensureScripts(chrome, tabId) {
    try {
      if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') return false;
      // 旧隔离世界里可能残留 __bjfContentLoaded，不删掉新注入的 content.js 会直接 return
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
        await chrome.scripting.executeScript({ target: { tabId: tabId }, files: MAIN_SCRIPTS, world: 'MAIN' });
      } catch (error) {
        // 主世界 token 桥补不上时其余脚本照常工作
      }
      await chrome.scripting.executeScript({ target: { tabId: tabId }, files: SCRIPTS });
      return true;
    } catch (error) {
      return false;
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 向单个标签页投递消息：无应答时先等页面加载完（内容脚本会在 document_idle 自动注入），
   * 仍无应答再补注入后重试一次。
   *
   * @param {object} chrome
   * @param {object} tab
   * @param {object} message
   * @param {{pollMs?:number, maxPolls?:number}} [opts]
   * @returns {Promise<{reply?:object, error?:string}>}
   */
  async function sendToTab(chrome, tab, message, opts) {
    const pollMs = opts && opts.pollMs != null ? opts.pollMs : 400;
    const maxPolls = opts && opts.maxPolls != null ? opts.maxPolls : 10;
    let lastError = '';

    const trySend = async () => {
      try {
        const reply = await chrome.tabs.sendMessage(tab.id, message);
        if (reply) return reply;
        lastError = '页面无应答';
      } catch (error) {
        lastError = errText(error);
      }
      return null;
    };

    let reply = await trySend();
    if (reply) return { reply: reply };

    // 页面还在加载：等它进入 complete，manifest 声明的内容脚本会自己注入
    if (tab.status === 'loading' && typeof chrome.tabs.get === 'function' && maxPolls > 0) {
      for (let i = 0; i < maxPolls; i++) {
        await sleep(pollMs);
        try {
          const now = await chrome.tabs.get(tab.id);
          if (!now || now.status === 'complete') break;
        } catch (error) {
          break;
        }
      }
      reply = await trySend();
      if (reply) return { reply: reply };
    }

    if (await ensureScripts(chrome, tab.id)) {
      reply = await trySend();
      if (reply) return { reply: reply };
    }
    return { error: lastError || '页面无应答' };
  }

  /**
   * 把消息交给任意一个可用的 BOSS 标签页：逐个试，单个失败不影响其它的。
   *
   * @param {object} chrome
   * @param {object} message
   * @param {{lastIds?:number[], pollMs?:number, maxPolls?:number}} [opts]
   * @returns {Promise<{tab?:object, reply?:object, error?:string, code?:string, detail?:string}>}
   */
  async function send(chrome, message, opts) {
    const options = opts || {};
    const found = await scan(chrome, options.lastIds);
    if (found.tabs.length === 0) {
      if (found.gates > 0) {
        return { error: 'BOSS 页面停在安全验证页，先完成验证或换一个 BOSS 标签页', code: 'gate' };
      }
      return { error: '没有可用的 BOSS 页面（先打开一个 BOSS 标签页）', code: 'no-tab' };
    }

    let lastError = '';
    for (const tab of found.tabs) {
      const hit = await sendToTab(chrome, tab, message, options);
      if (hit.reply) return { tab: tab, reply: hit.reply };
      if (hit.error) lastError = hit.error;
    }
    return {
      error: `BOSS 页面未就绪（试了 ${found.tabs.length} 个标签页），在 BOSS 页刷新一下再试`,
      code: 'not-ready',
      detail: lastError
    };
  }

  return {
    ZHIPIN_PREFIX: ZHIPIN_PREFIX,
    SCRIPTS: SCRIPTS,
    MAIN_SCRIPTS: MAIN_SCRIPTS,
    isGate: isGate,
    sortTabs: sortTabs,
    scan: scan,
    ensureScripts: ensureScripts,
    sendToTab: sendToTab,
    send: send
  };
});
