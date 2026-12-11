#!/usr/bin/env node
/**
 * dev/e2e-greet.js — 打招呼流程离线验证
 *
 * 账号被封、没法在真站点上验，所以这里用 CDP 把 https://www.zhipin.com/job_detail/*
 * 的响应替换成本地伪造的详情页，跑完「读任务 → 找按钮 → 点开 → 填话术 → 高亮发送键」整条链。
 *
 * 它能证明的：流程代码、任务匹配、填字方式、浮层渲染都正常，且**没有触发任何发送**。
 * 它不能证明的：选择器在真实 BOSS DOM 上是否命中——那只能等解封后第一次用的时候看。
 *
 * 跑法：node dev/e2e-greet.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9416;
const JOB_ID = 'fake1abc';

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

// 伪造的详情页：按钮先有，聊天框在点击 400ms 后才插入——
// 这样能顺带验 waitFor 是真的在等，而不是靠运气一次性抓到。
// __sentCount 用来证明「没有替用户按发送」。
const FAKE_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Java 后端 - 伪造详情页</title>
<style>body{font:14px/1.6 sans-serif;padding:24px}</style></head>
<body>
  <h1>Java 后端开发工程师</h1>
  <div class="job-op"><a class="btn btn-startchat" href="javascript:void 0">立即沟通</a></div>
  <script>
    window.__sentCount = 0;
    window.__btnClicks = 0;
    document.querySelector('.btn-startchat').addEventListener('click', function () {
      window.__btnClicks++;
      setTimeout(function () {
        var wrap = document.createElement('div');
        wrap.className = 'chat-input';
        var editor = document.createElement('div');
        editor.setAttribute('contenteditable', 'true');
        editor.style.cssText = 'min-height:40px;border:1px solid #ccc;padding:8px';
        wrap.appendChild(editor);
        var send = document.createElement('button');
        send.className = 'send-message';
        send.textContent = '发送';
        send.addEventListener('click', function () { window.__sentCount++; });
        wrap.appendChild(send);
        document.body.appendChild(wrap);
      }, 400);
    });
  <\/script>
</body></html>`;

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-greet-' + Date.now());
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
    const v = await waitCdp();
    console.log('\n== 运行时（' + v.Browser + '）==');

    // ---- 造任务 ----
    const seed = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);
    const TEXT = '您好，看到贵司在招「Java 后端开发工程师」，我有 8 年经验，方便聊聊吗？';
    const JOBS = [
      { id: 'job-1', title: 'Java 后端开发工程师', company: '某科技', salary: '30-45K', salaryStatus: 'ok', location: '深圳·南山区', skills: ['Spring Boot', 'MySQL'] },
      { id: 'job-2', title: '资深 Java 工程师', company: '另一家', salary: '35-50K', salaryStatus: 'ok', location: '深圳·宝安区', skills: ['Java', 'Redis'] },
      { id: 'job-3', title: '后端架构师', company: '第三家', salary: '40-60K', salaryStatus: 'ok', location: '深圳·福田区', skills: ['微服务'] }
    ];
    await seed.eval(`(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(JOBS)},
        profile: { titles: ['Java 后端'], years: 8, city: '深圳' },
        profileVersion: 1,
        greetTemplate: '',
        greetTasks: { '${JOB_ID}': { text: ${JSON.stringify(TEXT)}, at: Date.now() } },
        greeted: { 'job-2': Date.now() }
      });
      return true;
    })()`);

    // 顺手验一下话术模块在扩展页里也算得出东西（不是只有 Node 里能跑）
    const built = await seed.eval(`Greet.buildMessage(
      { title: 'Java 后端开发工程师', skills: ['Spring Boot', 'MySQL'] },
      { titles: ['Java 后端'], years: 8 },
      ''
    )`);
    if (typeof built === 'string' && built.indexOf('Java 后端开发工程师') >= 0) ok('扩展页内 Greet 可用：' + built.slice(0, 24) + '…');
    else bad('扩展页内 Greet 不可用', String(built));
    seed.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed.targetId}`);
    await sleep(400);

    // ---- 数据页：行内打招呼按钮 ----
    const shotDir = path.join(__dirname, 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1600);
    const dashState = await dash.eval(`({
      greetButtons: document.querySelectorAll('button[data-greet]').length,
      doneButtons: document.querySelectorAll('button[data-greet].done').length,
      actButtons: document.querySelectorAll('td.act button').length
    })`);
    if (dashState.greetButtons === 3) ok('每行都有打招呼按钮（3 条）');
    else bad('打招呼按钮数量不对', JSON.stringify(dashState));
    if (dashState.doneButtons === 1) ok('已联系过的那条标成了 done 状态');
    else bad('done 状态不对', 'done=' + dashState.doneButtons);
    // 默认视口太矮，表格只露出表头；把视口撑高，截图才看得到行内按钮
    await dash.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    const dashShot = await dash.send('Page.captureScreenshot', { format: 'png' });    fs.writeFileSync(path.join(shotDir, 'greet-data-page.png'), Buffer.from(dashShot.data, 'base64'));
    info('数据页截图 → dev/shots/greet-data-page.png');
    dash.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${dash.targetId}`);
    await sleep(300);

    // ---- 设置页：话术模板与实时预览 ----
    const opt = await Cdp.openPage(`chrome-extension://${EXT}/options.html`);
    await sleep(1500);
    const optState = await opt.eval(`({
      hasTemplate: !!document.getElementById('fGreetTemplate'),
      preview: (document.getElementById('greetPreview') || {}).textContent || ''
    })`);
    if (optState.hasTemplate) ok('设置页有「打招呼话术」区块');
    else bad('话术区块没渲染');
    if (optState.preview.indexOf('Java 后端开发工程师') >= 0) ok('预览实时渲染出示例话术');
    else bad('预览没内容', optState.preview);
    // 换模板后预览要立刻跟着变
    await opt.eval(`(() => {
      const box = document.getElementById('fGreetTemplate');
      box.value = '你好，应聘{company}的{title}，方便聊聊吗';
      box.dispatchEvent(new Event('input'));
    })()`);
    await sleep(200);
    const custom = await opt.eval(`document.getElementById('greetPreview').textContent`);
    if (custom.indexOf('某科技') >= 0) ok('自定义模板即时生效：' + custom);
    else bad('自定义模板没生效', custom);
    // 设置页太长，话术卡在下面，截图前滚过去
    await opt.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
    await opt.eval(`document.getElementById('greetCard').scrollIntoView({ block: 'center' })`);
    await sleep(500);
    const optShot = await opt.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'greet-options.png'), Buffer.from(optShot.data, 'base64'));
    info('设置页截图 → dev/shots/greet-options.png');
    opt.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${opt.targetId}`);
    await sleep(300);

    // ---- 接管 fake 详情页 ----
    const page = await Cdp.openPage('about:blank');
    page.on('Fetch.requestPaused', async (p) => {
      try {
        await page.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(FAKE_HTML).toString('base64')
        });
      } catch (e) { /* ignore */ }
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    info('已接管 www.zhipin.com 的响应');

    await page.send('Page.navigate', { url: `https://www.zhipin.com/job_detail/${JOB_ID}.html` });
    await sleep(3200);

    console.log('\n== 1. 页面被正确替换 ==');
    const pageState = await page.eval(`({
      title: document.title,
      href: location.href,
      hasBtn: !!document.querySelector('.btn-startchat'),
      btnClicks: window.__btnClicks || 0
    })`);
    if (pageState.title.indexOf('伪造') >= 0) ok('跑在伪造页上（' + pageState.href + '）');
    else bad('页面没被替换', pageState.title);
    if (pageState.hasBtn) ok('「立即沟通」按钮存在');
    else bad('按钮不存在');

    console.log('\n== 2. content script 自动点开聊天框 ==');
    if (pageState.btnClicks >= 1) ok('按钮被点了 ' + pageState.btnClicks + ' 次（扩展自动触发）');
    else bad('按钮没被点，maybeGreet 没跑或没找到按钮');

    console.log('\n== 3. 话术已填进输入框 ==');
    const filled = await page.eval(`(() => {
      const el = document.querySelector('[contenteditable="true"]');
      const send = document.querySelector('.send-message');
      return {
        hasEditor: !!el,
        text: el ? el.textContent : '',
        sendOutline: send ? send.style.outline : '',
        sentCount: window.__sentCount || 0
      };
    })()`);
    if (filled.hasEditor) ok('聊天框出现了');
    else bad('聊天框没出现，waitFor 没等到');
    if (filled.text.indexOf('Java 后端开发工程师') >= 0) ok('话术已写入：' + filled.text.slice(0, 30) + '…');
    else bad('话术没写进去', JSON.stringify(filled.text));
    // style.outline 会被浏览器规范化成 rgb(...)，两种写法都认
    if (/rgb\(0,\s*179,\s*138\)|00b38a/i.test(filled.sendOutline)) ok('发送键被高亮（引导用户按这里）');
    else bad('发送键没高亮', filled.sendOutline);

    console.log('\n== 4. 关键：没有替用户发送 ==');
    if (filled.sentCount === 0) ok('发送点击次数 = 0，人没按就不发');
    else bad('竟然自动发送了', 'sent=' + filled.sentCount);

    console.log('\n== 5. 浮层提示 ==');
    const overlayText = await page.eval(`(() => {
      // 浮层挂在 documentElement 下（不是 body），用 shadowRoot 认它
      const hosts = Array.from(document.documentElement.children).filter((el) => el && el.shadowRoot);
      const hit = hosts.find((el) => (el.shadowRoot.textContent || '').indexOf('话术已填好') >= 0);
      return hit ? hit.shadowRoot.textContent : '';
    })()`);
    if (overlayText) ok('右下角浮层提示：' + overlayText.replace(/\s+/g, ' ').trim());
    else bad('没看到浮层提示');

    console.log('\n== 6. 任务用掉即清，不会二次填充 ==');
    // chrome.storage 只在扩展页 / content script 里可用，页面主世界查不到，得另开一页
    const check = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    const left = await check.eval(`(async () => {
      const st = await chrome.storage.local.get('greetTasks');
      return st.greetTasks ? Object.keys(st.greetTasks).length : 0;
    })()`);
    if (left === 0) ok('greetTasks 已清空');
    else bad('任务残留', 'keys=' + left);
    check.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${check.targetId}`);
    await sleep(300);

    // 再打开一次同一页面：没有任务就不该动页面
    const page2 = await Cdp.openPage('about:blank');
    page2.on('Fetch.requestPaused', async (p) => {
      try {
        await page2.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(FAKE_HTML).toString('base64')
        });
      } catch (e) { /* ignore */ }
    });
    await page2.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    await page2.send('Page.navigate', { url: `https://www.zhipin.com/job_detail/${JOB_ID}.html` });
    await sleep(2500);
    const second = await page2.eval(`({ btnClicks: window.__btnClicks || 0, editors: document.querySelectorAll('[contenteditable="true"]').length })`);
    if (second.btnClicks === 0 && second.editors === 0) ok('没有任务时正常浏览不被打扰');
    else bad('无任务却动了页面', JSON.stringify(second));

    page.close();
    page2.close();
  } catch (error) {
    bad('执行中断：' + ((error && error.message) || error));
  }

  console.log('');
  if (fails === 0) {
    console.log('全部通过');
    process.exit(0);
  }
  console.log(fails + ' 项失败');
  process.exit(1);
})();
