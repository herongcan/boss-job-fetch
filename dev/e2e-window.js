#!/usr/bin/env node
/**
 * dev/e2e-window.js — 新标签页是否落在「本页所在窗口」的端到端验证
 *
 * 背景：无痕窗口有独立的 windowId，而扩展后台跑在普通配置里。打开页面时
 * 不带 windowId，Chrome 就用后台的当前窗口，于是无痕里点「导出数据」会
 * 在普通窗口弹出来——登录态直接串到另一个账号。
 *
 * 这里能验的是「代码确实把当前窗口 id 传下去了」，验不了的是无痕本身：
 * 无痕里运行扩展需要用户在 chrome://extensions 手动授权，脚本开不了。
 *
 * 跑法：node dev/e2e-window.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9417;

let fails = 0;
const ok = (m) => console.log('  PASS ' + m);
const bad = (m, extra) => { fails++; console.log('  FAIL ' + m + (extra ? ' → ' + extra : '')); };
const info = (m) => console.log('  ·    ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const env = process.env.CFT_BIN;
  if (env && fs.existsSync(env)) return env;
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (!fs.existsSync(cache)) return null;
  for (const dir of fs.readdirSync(cache)) {
    if (!dir.startsWith('chromium-')) continue;
    for (const arch of ['chrome-mac-arm64', 'chrome-mac', 'chrome-mac-x64']) {
      const bin = path.join(cache, dir, arch, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
      if (fs.existsSync(bin)) return bin;
    }
  }
  return null;
}

function extensionId(dir) {
  const real = fs.realpathSync(dir);
  const hex = require('crypto').createHash('sha256').update(real).digest('hex').slice(0, 32);
  return hex.split('').map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    const cdp = new Cdp(ws);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && cdp.pending.has(m.id)) {
        const { res, rej } = cdp.pending.get(m.id);
        cdp.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    };
    return cdp;
  }
  static async openPage(url) {
    const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
    const cdp = await Cdp.connect(t.webSocketDebuggerUrl);
    cdp.targetId = t.id;
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    return cdp;
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error');
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

async function waitCdp() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return r.json();
    } catch (e) { /* 还没起来 */ }
    await sleep(300);
  }
  throw new Error('CDP 未就绪');
}

// 把 chrome.tabs.create 换掉，只记录参数不真开页面。
// 断言点是「调用里带没带 windowId」，真开页面反而会干扰后续计数。
const CAPTURE = `
window.__cap = null;
window.__realCreate = window.__realCreate || chrome.tabs.create.bind(chrome.tabs);
chrome.tabs.create = (o) => { window.__cap = o; return Promise.resolve({ id: -1 }); };
`;

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-window-' + Date.now());
  info('扩展 ID: ' + EXT);

  const child = spawn(bin, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + profileDir,
    '--disable-extensions-except=' + ROOT,
    '--load-extension=' + ROOT,
    '--remote-debugging-port=' + PORT,
    'about:blank'
  ], { stdio: 'ignore' });

  const cleanup = () => {
    try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  };
  process.on('exit', cleanup);

  try {
    await waitCdp();
    await sleep(800);

    console.log('\n== 1. 侧边栏「导出数据」把窗口 id 带下去了 ==');
    const panel = await Cdp.openPage(`chrome-extension://${EXT}/panel.html`);
    await sleep(1200);
    const winId = await panel.eval('(async () => (await chrome.windows.getCurrent()).id)()');
    if (typeof winId === 'number') ok('拿到当前窗口 id: ' + winId);
    else bad('拿不到当前窗口 id', String(winId));

    await panel.eval(CAPTURE);
    await panel.eval(`document.getElementById('exportBtn').click()`);
    await sleep(400);
    const capExport = await panel.eval('window.__cap');
    if (!capExport) bad('导出数据没有调用 tabs.create');
    else {
      if (capExport.windowId === winId) ok('windowId 命中当前窗口: ' + capExport.windowId);
      else bad('windowId 不对', 'got ' + capExport.windowId + ' want ' + winId);
      if (String(capExport.url).endsWith('/export.html')) ok('目标是数据页');
      else bad('目标不是数据页', capExport.url);
    }

    console.log('\n== 2. 侧边栏「求职画像」同样钉在当前窗口 ==');
    await panel.eval('window.__cap = null');
    await panel.eval(`document.getElementById('profileBtn').click()`);
    await sleep(400);
    const capProfile = await panel.eval('window.__cap');
    if (!capProfile) bad('画像按钮没有调用 tabs.create');
    else {
      if (capProfile.windowId === winId) ok('windowId 命中当前窗口');
      else bad('windowId 不对', 'got ' + capProfile.windowId);
      if (String(capProfile.url).endsWith('/options.html')) ok('目标是设置页');
      else bad('目标不是设置页', capProfile.url);
    }

    console.log('\n== 3. 数据页「求职画像」也走同一条路径 ==');
    const page = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);
    const dataWin = await page.eval('(async () => (await chrome.windows.getCurrent()).id)()');
    await page.eval(CAPTURE);
    await page.eval(`document.getElementById('profileBtn').click()`);
    await sleep(400);
    const capData = await page.eval('window.__cap');
    if (!capData) bad('数据页画像按钮没有调用 tabs.create');
    else if (capData.windowId === dataWin) ok('windowId 命中数据页所在窗口: ' + dataWin);
    else bad('windowId 不对', 'got ' + capData.windowId + ' want ' + dataWin);

    console.log('\n== 4. 「打招呼」开的岗位页也钉在当前窗口 ==');
    // 无痕里用另一个账号，这条最要紧：开错窗口就等于用错账号发消息
    const seedJob = {
      id: 'w-1', title: 'Java 后端开发工程师', company: '某科技',
      salary: '30-45K', salaryMin: 30, salaryMax: 45, salaryStatus: 'ok',
      location: '深圳·南山区', experience: '5-10年', education: '本科',
      skills: ['Java', 'Spring Boot'], description: '负责后端开发',
      url: 'https://www.zhipin.com/job_detail/w1.html', crawlTime: '2026-12-11 10:00'
    };
    await page.eval(`(async () => {
      await chrome.storage.local.set({
        jobs: [${JSON.stringify(seedJob)}],
        profile: { titles: ['Java 后端'], years: 8, city: '深圳' },
        profileVersion: 1
      });
      return true;
    })()`);
    await page.send('Page.reload');
    await sleep(1800);
    await page.eval(CAPTURE);
    const clicked = await page.eval(`(() => {
      const btn = document.querySelector('button[data-greet]');
      if (!btn) return 'no-button';
      btn.click();
      return 'ok';
    })()`);
    if (clicked !== 'ok') bad('行内没有打招呼按钮', clicked);
    else {
      await sleep(900);
      const capGreet = await page.eval('window.__cap');
      if (!capGreet) bad('打招呼没有调用 tabs.create');
      else {
        if (capGreet.windowId === dataWin) ok('岗位页 windowId 命中当前窗口');
        else bad('windowId 不对', 'got ' + capGreet.windowId + ' want ' + dataWin);
        if (String(capGreet.url).indexOf('zhipin.com') > 0) ok('目标是岗位页');
        else bad('目标不是岗位页', capGreet.url);
      }
    }

    console.log('\n' + (fails === 0 ? '全部通过' : fails + ' 项失败'));
  } catch (error) {
    bad('脚本异常', error && error.message);
    console.log('\n' + fails + ' 项失败');
  } finally {
    try { await fetch(`http://127.0.0.1:${PORT}/json/close/all`); } catch (e) { /* ignore */ }
    cleanup();
    process.exit(fails === 0 ? 0 : 1);
  }
})();
