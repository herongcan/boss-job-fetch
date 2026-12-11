// 把新开的标签页钉在「调用方所在的那个窗口」。
//
// 为什么不能只写 chrome.tabs.create({url})：不传 windowId 时 Chrome 取的是
// 扩展后台所在的窗口，后台跑在普通配置里，无痕窗口点出来就会在普通窗口弹页面，
// 登录态直接串到另一个账号。
//
// 为什么不能只写 chrome.windows.getCurrent()：无痕下这个调用可能抛错，也可能
// 返回普通窗口（侧边栏的托管位置与窗口不总是一致）。这里用「无痕上下文」做交叉
// 校验：明确处于无痕上下文时，拒绝落在非无痕窗口，再去别处找。
(function (root) {
  function inIncognito() {
    try {
      return !!(chrome.extension && chrome.extension.inIncognitoContext);
    } catch (error) {
      return false;
    }
  }

  async function windowInfo(id) {
    try {
      return await chrome.windows.get(id);
    } catch (error) {
      return null;
    }
  }

  // 返回 { id, seen }：seen 记录每个来源解析出的窗口，诊断时直接打出来看
  async function pickWindowId() {
    const wantIncognito = inIncognito();
    const seen = [];

    async function take(id, source) {
      if (id === null || id === undefined) return null;
      const win = await windowInfo(id);
      if (!win) {
        seen.push(source + '=#' + id + '(取不到详情)');
        return null;
      }
      seen.push(source + '=#' + win.id + (win.incognito ? '(无痕)' : '(普通)'));
      // 只在「明确是无痕上下文」时做严格校验；反过来不校验——无痕页面有时
      // 会报 false，这时宁可按它自己说的走，也好过全都落到普通窗口。
      if (wantIncognito && !win.incognito) return null;
      return win.id;
    }

    // 1) 本页所在的标签页（数据页、设置页有 tab；侧边栏没有）
    try {
      const tab = await chrome.tabs.getCurrent();
      if (tab) {
        const id = await take(tab.windowId, 'tab');
        if (id !== null) return { id, seen, wantIncognito };
      }
    } catch (error) {
      seen.push('tab=err');
    }

    // 2) 页面自己认为的当前窗口
    try {
      const win = await chrome.windows.getCurrent();
      if (win) {
        const id = await take(win.id, 'current');
        if (id !== null) return { id, seen, wantIncognito };
      }
    } catch (error) {
      seen.push('current=err');
    }

    // 3) 最后聚焦的窗口
    try {
      const win = await chrome.windows.getLastFocused();
      if (win) {
        const id = await take(win.id, 'focused');
        if (id !== null) return { id, seen, wantIncognito };
      }
    } catch (error) {
      seen.push('focused=err');
    }

    // 4) 兜底：只有在无痕上下文里才扫窗口列表。
    // 普通上下文里随便挑一个普通窗口没有意义——Chrome 默认的「最后聚焦窗口」
    // 更符合人的预期，扫出来的第一个反而可能是别的窗口。
    if (wantIncognito) {
      try {
        const all = await chrome.windows.getAll({ windowTypes: ['normal', 'popup'] });
        const hit = all.find((win) => win.incognito);
        if (hit) {
          seen.push('scan=#' + hit.id + '(无痕)');
          return { id: hit.id, seen, wantIncognito };
        }
      } catch (error) {
        seen.push('scan=err');
      }
    }

    return { id: null, seen, wantIncognito };
  }

  async function inThisWindow(url, extra) {
    const picked = await pickWindowId();
    const options = Object.assign({ url: url, active: true }, extra || {});
    if (picked.id !== null) options.windowId = picked.id;
    const tab = await chrome.tabs.create(options);
    return {
      tab: tab,
      windowId: picked.id,
      wantIncognito: picked.wantIncognito,
      seen: picked.seen
    };
  }

  // 一句话说清这次到底把页面开到哪儿了，供侧边栏日志/提示使用
  function describe(result) {
    if (!result) return '';
    const where = result.windowId === null ? '让 Chrome 自己决定' : '窗口 #' + result.windowId;
    const ctx = result.wantIncognito ? '无痕上下文' : '普通上下文';
    return ctx + ' → ' + where;
  }

  root.OpenTab = { inThisWindow: inThisWindow, pickWindowId: pickWindowId, inIncognito: inIncognito, describe: describe };
})(window);
