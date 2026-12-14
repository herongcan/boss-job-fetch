#!/usr/bin/env node
/**
 * dev/e2e-page-dark.js — BOSS 页面反色的端到端验证
 *
 * 单测只能证明「插了 class 和 style」，证明不了「反色真的生效」——这得让浏览器算一遍样式。
 * 所以这里把 page-dark.js 原样喂进一个真实页面，用 getComputedStyle 读 filter，
 * 再模拟三种真实场景：开关关掉、BOSS 把 html 的 class 抹了、侧栏按钮点两下。
 *
 * 说明：BOSS 域名没法在本地伪造（要真证书），所以 CSS 部分的验证用 about:blank +
 * 假 chrome.storage 跑；「侧栏开关」那一段是真的扩展页、真的 storage。
 *
 * 跑法：node dev/e2e-page-dark.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9421;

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
    this.handlers = new Map();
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
      } else if (m.method && cdp.handlers.has(m.method)) {
        cdp.handlers.get(m.method)(m.params);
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
  on(method, fn) { this.handlers.set(method, fn); }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error');
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

async function waitCdp() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return r.json();
    } catch (e) { /* 还没起来 */ }
    await sleep(300);
  }
  throw new Error('CDP 未就绪');
}

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-pagedark-' + Date.now());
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
    const SRC = fs.readFileSync(path.join(ROOT, 'page-dark.js'), 'utf8');
    const page = await Cdp.openPage('about:blank');
    // about:blank 里没有 body 之外的东西，先铺点内容再喂脚本
    await page.eval(`(() => {
      document.body.innerHTML = '<div id="card" style="background:#fff;color:#222">岗位卡片</div><img id="logo" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">';
      // 假 chrome：get 直接返回已开启，onChanged 把监听函数留给测试手动触发
      window.chrome = {
        runtime: { id: 'fake-for-test' },
        storage: {
          local: { get: () => Promise.resolve({ pageDark: true }) },
          onChanged: { addListener: (fn) => { window.__onChange = fn; } }
        }
      };
      return true;
    })()`);

    console.log('\n== 1. 开启后 CSS 真的生效（真浏览器算样式）==');
    await page.eval(`${SRC}\ntrue`);
    await sleep(300);
    const on = await page.eval(`(() => {
      const html = document.documentElement;
      return {
        cls: html.className,
        filter: getComputedStyle(html).filter,
        hasStyle: !!document.getElementById('bf-page-dark-style'),
        imgFilter: getComputedStyle(document.getElementById('logo')).filter,
        cardFilter: getComputedStyle(document.getElementById('card')).filter,
        hooked: typeof window.__onChange === 'function'
      };
    })()`);
    if (/bf-page-dark/.test(on.cls)) ok('html 上挂到 bf-page-dark');
    else bad('类名没加上', on.cls);
    if (/invert/.test(on.filter) && /hue-rotate/.test(on.filter)) ok('根元素 filter 计算值 = ' + on.filter);
    else bad('反色没生效', on.filter);
    if (on.hasStyle) ok('注入的 style 留在页面里（切换时能整块摘掉）');
    else bad('style 不在，关闭时无从清理');
    if (/hue-rotate/.test(on.imgFilter)) ok('图片被再反一次（否则是负片）：' + on.imgFilter);
    else bad('图片没还原', on.imgFilter);
    if (on.cardFilter === 'none') ok('普通文字容器不做二次反色（只有图片类需要）');
    else bad('文字容器被重复反色了', on.cardFilter);
    if (on.hooked) ok('已订阅 storage 变化（开关能实时生效，不用刷新）');
    else bad('没有订阅 storage 变化');

    const shotDir = path.join(__dirname, 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    const shot = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'page-dark.png'), Buffer.from(shot.data, 'base64'));
    info('反色截图 → dev/shots/page-dark.png');

    console.log('\n== 2. 关掉要摘干净 ==');
    await page.eval(`window.__onChange({ pageDark: { newValue: false } }, 'local'); true`);
    await sleep(200);
    const off = await page.eval(`({
      cls: document.documentElement.className,
      filter: getComputedStyle(document.documentElement).filter,
      hasStyle: !!document.getElementById('bf-page-dark-style')
    })`);
    if (!/bf-page-dark/.test(off.cls)) ok('类名摘掉了');
    else bad('类名还在', off.cls);
    if (off.filter === 'none') ok('filter 回到 none，页面恢复原样');
    else bad('还在反色', off.filter);
    if (!off.hasStyle) ok('style 一起移除，不留死样式');
    else bad('style 残留');

    console.log('\n== 3. 再开，并模拟 BOSS 把 class 抹掉 ==');
    await page.eval(`window.__onChange({ pageDark: { newValue: true } }, 'local'); true`);
    await sleep(200);
    // BOSS 的脚本会整块重写 html 的 class，这时守护要能补回来
    await page.eval(`document.documentElement.className = 'boss-modified'; true`);
    await sleep(300);
    const guarded = await page.eval(`({
      cls: document.documentElement.className,
      filter: getComputedStyle(document.documentElement).filter
    })`);
    if (/bf-page-dark/.test(guarded.cls)) ok('被抹掉的类名自动补回（SPA 切页/改版不至于掉色）');
    else bad('类名被抹后没补回', guarded.cls);
    if (/invert/.test(guarded.filter)) ok('补回后反色仍然生效');
    else bad('补回后没反色', guarded.filter);

    console.log('\n== 4. 侧栏开关：点一下落库、再点一下收回 ==');
    const panel = await Cdp.openPage(`chrome-extension://${EXT}/panel.html`);
    await sleep(1500);
    const btn0 = await panel.eval(`(async () => {
      await chrome.storage.local.remove('pageDark');
      await new Promise((r) => setTimeout(r, 100));
      const btn = document.getElementById('pageDarkBtn');
      return { exists: !!btn, on: btn && btn.classList.contains('on'), title: btn && btn.title };
    })()`);
    if (btn0.exists) ok('侧栏顶栏有页面深色按钮');
    else bad('按钮没渲染');

    await panel.eval(`document.getElementById('pageDarkBtn').click(); true`);
    await sleep(400);
    const btn1 = await panel.eval(`(async () => {
      const st = await chrome.storage.local.get('pageDark');
      const btn = document.getElementById('pageDarkBtn');
      return {
        stored: st.pageDark,
        on: btn.classList.contains('on'),
        text: btn.textContent,
        title: btn.title
      };
    })()`);
    if (btn1.stored === true) ok('点击后 pageDark = true 落库（BOSS 页订阅这个键）');
    else bad('storage 没写进去', btn1.stored);
    if (btn1.on) ok('按钮进入开启态（' + btn1.text + '）');
    else bad('按钮没有开启态');
    if (/已开启/.test(btn1.title)) ok('title 说清当前状态：' + btn1.title);
    else bad('title 没提示状态', btn1.title);

    await panel.eval(`document.getElementById('pageDarkBtn').click(); true`);
    await sleep(400);
    const btn2 = await panel.eval(`(async () => {
      const st = await chrome.storage.local.get('pageDark');
      return { stored: st.pageDark, on: document.getElementById('pageDarkBtn').classList.contains('on') };
    })()`);
    if (btn2.stored === false && !btn2.on) ok('再点一下关掉，storage 与按钮都回去了');
    else bad('关闭没生效', JSON.stringify(btn2));

    panel.close();
  } catch (error) {
    bad('执行中断', (error && error.message) || String(error));
  }

  console.log('');
  if (fails === 0) {
    console.log('全部通过');
    cleanup();
    process.exit(0);
  }
  console.log(fails + ' 项失败');
  cleanup();
  process.exit(1);
})();
