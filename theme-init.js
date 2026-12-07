// 首屏渲染前同步定主题，避免深色模式先闪一下白底。
// 必须是外链脚本：MV3 扩展页面默认 CSP 为 script-src 'self'，内联 <script> 会被拦截，
// 那样 data-theme 永远设不上，刷新就退回 CSS 默认的浅色。
(function () {
  var theme = null;
  try { theme = localStorage.getItem('bossJobFetch.theme'); } catch (error) { theme = null; }
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
})();
