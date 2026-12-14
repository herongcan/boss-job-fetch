/**
 * page-dark.js — 把 BOSS 直聘页面整页变暗（纯 CSS 反色）
 *
 * 为什么是反色而不是手写深色：BOSS 的颜色几乎全是硬编码（#fff / #333 / 品牌绿），
 * 没有统一的 CSS 变量可改。手写要逐个容器覆盖，四个页面加起来几百行，
 * 它一改版就得跟着补。反色只有一条规则，改版也不会坏，代价是品牌色略偏、图片要再反回来。
 *
 * 三个必须做对的地方：
 *   1. **逆变换顺序**。父级是 `invert(1) hue-rotate(180deg)`，子元素要写
 *      `hue-rotate(180deg) invert(1)`——两个滤镜都不交换，顺序反了色相会歪 10~20°。
 *      图片、视频、iframe 这些都是「内容本身有颜色」的，必须再反一次，否则是负片。
 *   2. **挂在 html 上而不是 body**。body 是 BOSS 自己的节点，随时可能被替换；
 *      html 的 class 只在整页刷新时重置，SPA 路由切换不会丢。document_start 时
 *      head 可能还不存在，style 挂到 documentElement 上一样生效。
 *   3. **失败要能收回**。开关关掉就把 class 和 style 一起摘掉，不留半深色的页面。
 *
 * 已知局限（反色方案的固有代价，不是 bug）：
 *   - 原生下拉框、日期选择器这类「浏览器自己绘制」的弹层不受 filter 控制，仍是浅色；
 *   - 二维码、CSS 背景图需要单独逆变换，这里只处理了 img/video/canvas/iframe 与常见二维码容器；
 *   - 全页 filter 会常驻一个合成层，超长列表滚动可能比平时费一点 GPU。
 *
 * 本模块是 UMD：Node 里 require 可以测 apply 的幂等与清理，浏览器里自动启动。
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PageDark = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const KEY = 'pageDark';
  const CLASS = 'bf-page-dark';
  const STYLE_ID = 'bf-page-dark-style';

  const INVERT = 'invert(1) hue-rotate(180deg)';
  const BACK = 'hue-rotate(180deg) invert(1)';

  const CSS = [
    // 底色先压暗一点：#f0f0f0 反色后是 #0f0f0f，比纯黑柔和
    'html.' + CLASS + '{background:#f0f0f0;filter:' + INVERT + '}',
    // 有自身颜色的内容再反一次（注意顺序与父级相反）
    'html.' + CLASS + ' img,',
    'html.' + CLASS + ' video,',
    'html.' + CLASS + ' canvas,',
    'html.' + CLASS + ' picture,',
    'html.' + CLASS + ' iframe{filter:' + BACK + '}',
    // 二维码反色后大概率扫不出来，这是功能损坏，值得赌一把类名
    'html.' + CLASS + ' [class*="qrcode"],',
    'html.' + CLASS + ' [class*="QRCode"]{filter:' + BACK + '}',
    // 打印岗位详情时不要黑底，纸上是白的
    '@media print{html.' + CLASS + '{filter:none;background:#fff}}'
  ].join('\n');

  /** 开关值判定：只有明确的 true 才算开，脏数据一律当关 */
  function enabled(value) {
    return value === true;
  }

  /**
   * 按「该不该开」调整页面。可重复调用，已有 style 不重建。
   * 传 doc 而不是直接用全局 document，Node 测试可以塞一个假 doc。
   */
  function apply(doc, on) {
    if (!doc || !doc.documentElement) return false;
    const rootEl = doc.documentElement;
    const want = !!on;
    const current = rootEl.classList.contains(CLASS);
    const style = doc.getElementById ? doc.getElementById(STYLE_ID) : null;

    if (want) {
      if (!style && doc.createElement) {
        const el = doc.createElement('style');
        el.id = STYLE_ID;
        el.textContent = CSS;
        // document_start 时 head 还没解析出来，挂 html 上同样生效
        (doc.head || rootEl).appendChild(el);
      }
      if (!current) rootEl.classList.add(CLASS);
    } else {
      if (current) rootEl.classList.remove(CLASS);
      if (style && style.parentNode) style.parentNode.removeChild(style);
    }
    return true;
  }

  /**
   * 守护：BOSS 有脚本会整块重写 html 的 class / 清掉外来 style
   * （改版、切 SPA 路由时都可能发生），丢了就补回来。
   * 只在开启时挂着，关掉立刻断开，别在关着的时候还监听整页。
   */
  let observer = null;
  let wanted = false;

  function stopGuard() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function startGuard(doc) {
    if (observer || typeof MutationObserver !== 'function') return;
    observer = new MutationObserver(() => {
      if (!wanted) return;
      // 只在真的被抹掉时才动手：无脑 add 会把自己再触发一遍
      if (!doc.documentElement.classList.contains(CLASS)) apply(doc, true);
    });
    // 只盯 html 的 class：BOSS 重写 class 是真实发生过的，删 style 很少见，
    // 而监听 head 的 childList 会在它每次加脚本时白跑一遍
    observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['class'] });
  }

  /** 读存储 + 订阅变化。只有真扩展环境才跑（Node 测试时没有 chrome）。 */
  function boot() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;

    const sync = (on) => {
      wanted = enabled(on);
      apply(document, wanted);
      if (wanted) startGuard(document);
      else stopGuard();
    };

    chrome.storage.local.get(KEY).then(
      (data) => sync(data && data[KEY]),
      () => sync(false)
    );

    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes[KEY]) return;
        sync(changes[KEY].newValue);
      });
    }
  }

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) boot();

  return {
    KEY: KEY,
    CLASS: CLASS,
    STYLE_ID: STYLE_ID,
    CSS: CSS,
    enabled: enabled,
    apply: apply
  };
});
