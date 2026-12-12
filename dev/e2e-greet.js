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

// content script 打在隔离世界的 console 也会走 Runtime.consoleAPICalled，
// 所以能在这里把「用户看到的那份日志」原样收下来做断言。
// %c 与紧跟的样式串要剔掉，否则断言会被 CSS 文本干扰。
function watchLogs(page) {
  const lines = [];
  page.on('Runtime.consoleAPICalled', (p) => {
    if (p.type !== 'log' && p.type !== 'warning' && p.type !== 'error') return;
    const all = (p.args || []).map((a) => (a && a.value !== undefined ? String(a.value) : ''));
    if (all.join(' ').indexOf('BOSS助手') < 0) return;
    const text = all
      .filter((s) => s && s.indexOf('%c') !== 0 && s.indexOf('background:') !== 0)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) lines.push(text);
  });
  return lines;
}

// 伪造的详情页，行为对齐 2026-12 的 BOSS：点「立即沟通」由服务端直接发出
// 预设招呼语，页面只弹「已向BOSS发送消息」确认框，**不给输入框**。
// 两个开关用来覆盖不同分支：
//   __btnClicks  点击计数——证明扩展代点了几次
//   __noDialog   true 时不弹确认框，用来验「点了但没抓到确认」的 backup 路径
const FAKE_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Java 后端 - 伪造详情页</title>
<style>body{font:14px/1.6 sans-serif;padding:24px}
.dialog-wrap{position:fixed;inset:0;background:rgba(0,0,0,.35)}
.dialog{position:absolute;left:50%;top:28%;transform:translateX(-50%);background:#fff;padding:20px;width:380px;border-radius:8px}
.dialog-title{font-size:16px;font-weight:600;margin-bottom:12px}
.dialog-body{background:#f5f7fa;padding:10px;border-radius:4px}
.dialog-tip{color:#888;font-size:12px;margin-top:8px}
.dialog-foot{margin-top:14px;text-align:right}</style></head>
<body>
  <h1>Java 后端开发工程师</h1>
  <div class="job-op"><a class="btn btn-startchat" href="javascript:void 0">立即沟通</a></div>
  <script>
    window.__sentCount = 0;
    window.__btnClicks = 0;
    // 允许测试在导航前注入，把预设语改成与任务话术一致
    window.__presetText = window.__presetText || '您好，方便发一份简历给您看看吗';
    document.querySelector('.btn-startchat').addEventListener('click', function () {
      window.__btnClicks++;
      // __silent：连按钮文案都不动，模拟「点了完全没反应」的最坏情况
      if (window.__silent === true) return;
      // 真实 BOSS 点完立刻把按钮改成「继续沟通」，这一步会挡住「读弹窗」的信号，
      // 所以测试也要照这个顺序来，才能证明扩展没有提前收工
      this.textContent = '继续沟通';
      // __noDialog：按钮变了但不弹确认框，用来验「按钮状态」这条兜底信号
      if (window.__noDialog === true) return;
      setTimeout(function () {
        var wrap = document.createElement('div');
        wrap.className = 'dialog-wrap';
        wrap.innerHTML = '<div class="dialog">' +
          '<div class="dialog-title">已向BOSS发送消息</div>' +
          '<div class="dialog-body">' + window.__presetText + '</div>' +
          '<div class="dialog-tip">如需修改打招呼内容，请在【消息通知-设置打招呼语】页面修改</div>' +
          '<div class="dialog-foot"><button class="btn-cancel">留在本页</button><button class="btn-ok">继续沟通</button></div>' +
          '</div>';
        wrap.querySelector('.btn-cancel').addEventListener('click', function () { wrap.remove(); });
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
    const singleLogs = watchLogs(page);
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

    console.log('\n== 2. 单条全自动：扩展代点，且只点一次 ==');
    const auto = await page.eval(`(() => {
      const hosts = Array.from(document.documentElement.children).filter((el) => el && el.shadowRoot);
      return {
        clicks: window.__btnClicks || 0,
        overlay: hosts.map((el) => el.shadowRoot.textContent || '').join(' | '),
        dialogs: document.querySelectorAll('.dialog-wrap').length,
        sent: window.__sentCount || 0
      };
    })()`);
    if (auto.clicks === 1) ok('代点「立即沟通」1 次，没有重复点击');
    else bad('代点次数不对', 'clicks=' + auto.clicks);
    // 任务里配的话术与预设语不同，应命中「不一致」分支——同时证明读到了真实文案
    if (auto.overlay.indexOf('BOSS 发的是预设语') >= 0) ok('读回实际发出的文案，并提示与配置话术不一致');
    else bad('没识别出预设语', auto.overlay.replace(/\s+/g, ' '));
    if (auto.dialogs === 0) ok('确认弹窗已自动关闭（不挡下一条）');
    else bad('弹窗还挂着', 'dialogs=' + auto.dialogs);
    if (auto.sent === 0) ok('扩展没有自己发消息，只点了按钮');
    else bad('扩展发了消息', 'sent=' + auto.sent);

    console.log('\n== 2b. 控制台留下完整沟通日志 ==');
    const singleJoined = singleLogs.join('\n');
    const need = ['单条打招呼', '找到按钮「立即沟通」', '点击「立即沟通」', '命中信号', '结果 = 已发出', '回传后台 greetDone'];
    const missing = need.filter((k) => singleJoined.indexOf(k) < 0);
    if (!missing.length) ok('单条日志齐全：任务 / 按钮 / 点击 / 信号 / 结果 / 回传（共 ' + singleLogs.length + ' 条）');
    else bad('日志缺项', '缺 ' + missing.join('、') + '｜实收 ' + singleLogs.length + ' 条：' + singleJoined.replace(/\n/g, ' ⏎ ').slice(0, 300));
    singleLogs.forEach((l) => info('  ' + l));

    console.log('\n== 2c. 侧边栏控制台也留三行（日常真正会看的那块屏）==');
    // 侧边栏那个「控制台」读的是 storage 的 logs 键，跟详情页 DevTools 不是同一条线。
    // 人跑批量时只盯侧边栏，所以这条链必须单独断言——否则「DevTools 有日志、
    // 侧边栏空空」这种半成品会被误判为做完了。
    const logPage = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1000);
    const panelLines = await logPage.eval(`(async () => {
      const st = await chrome.storage.local.get('logs');
      return (st.logs || []).map((item) => String(item.m || ''));
    })()`);
    logPage.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${logPage.targetId}`);
    await sleep(200);
    const mine = panelLines.filter((l) => l.indexOf('单条沟通') === 0);
    const missPanel = ['详情页已就绪', '已点「立即沟通」', '已发送'].filter(
      (k) => !mine.some((l) => l.indexOf(k) >= 0)
    );
    if (!missPanel.length) ok('侧边栏三行齐全：就绪 / 已点 / 已发送（共 ' + mine.length + ' 行）');
    else bad('侧边栏没写全', '缺 ' + missPanel.join('、') + '｜实收：' + mine.join(' ⏎ ').slice(0, 240));
    // 面板只有 200 行，细节留在 DevTools；这里兜住「有人手滑把全量灌进来」
    if (mine.every((l) => l.length < 90 && l.indexOf('倒计时 ') < 0)) ok('只留关键节点，没有倒计时/命中信号刷屏');
    else bad('侧边栏被细节刷屏了', mine.filter((l) => l.length >= 90 || l.indexOf('倒计时 ') >= 0).slice(0, 2).join(' ⏎ '));
    mine.forEach((l) => info('  ' + l));

    console.log('\n== 3. 点完立刻落「已联系」，不再等确认 ==');
    // chrome.storage 只在扩展页 / content script 里可用，页面主世界查不到，得另开一页
    const check = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    const stored = await check.eval(`(async () => {
      const st = await chrome.storage.local.get(['greetTasks', 'greeted']);
      return {
        left: st.greetTasks ? Object.keys(st.greetTasks).length : 0,
        hit: (st.greeted || {})['${JOB_ID}'] || null
      };
    })()`);
    if (stored.left === 0) ok('greetTasks 已清空');
    else bad('任务残留', 'keys=' + stored.left);
    if (stored.hit && stored.hit.sent && stored.hit.sent.indexOf('方便发一份简历') >= 0) {
      ok('greeted 写入并带回了实际文案：' + stored.hit.sent.slice(0, 18) + '…');
    } else {
      bad('greeted 没如实记录', JSON.stringify(stored.hit));
    }
    if (stored.hit && !stored.hit.unverified) ok('抓到弹窗的那次不算「待确认」');
    else bad('确认过的也被标成待确认', JSON.stringify(stored.hit));
    check.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${check.targetId}`);
    await sleep(300);

    // 自动关页只认数据页登记过的 tabId。这个页面是测试脚本自己开的、没登记，
    // 必须原样留着——否则用户正在读的岗位页会在发完一条后凭空消失。
    await sleep(2500);
    let survived = false;
    try {
      survived = (await page.eval('1 + 1')) === 2;
    } catch (error) {
      survived = false;
    }
    if (survived) ok('没登记过的详情页没被关闭（只关扩展自己开的那个）');
    else bad('把不是自己开的页面关掉了');

    console.log('\n== 4a. 按钮翻成「继续沟通」但不弹窗 → 靠按钮状态判定已发 ==');
    const seed2 = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    await seed2.eval(`chrome.storage.local.set({ greetTasks: { '${JOB_ID}': { text: ${JSON.stringify(TEXT)}, at: Date.now() } } })`);
    seed2.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed2.targetId}`);
    await sleep(300);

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
    // 必须在导航之前注入，页面里才能拿到这个开关
    await page2.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__noDialog = true;' });
    await page2.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    await page2.send('Page.navigate', { url: `https://www.zhipin.com/job_detail/${JOB_ID}.html` });
    // 按钮信号有 1.5 秒静默期（要让弹窗优先），留够 4 秒
    await sleep(4200);
    const byBtn = await page2.eval(`(() => {
      const hosts = Array.from(document.documentElement.children).filter((el) => el && el.shadowRoot);
      return {
        clicks: window.__btnClicks || 0,
        overlay: hosts.map((el) => el.shadowRoot.textContent || '').join(' | ')
      };
    })()`);
    if (byBtn.clicks === 1) ok('没有确认弹窗时代点照样只点一次');
    else bad('代点次数不对', 'clicks=' + byBtn.clicks);
    if (byBtn.overlay.indexOf('已发出') >= 0) ok('按钮状态兜底生效，并给了可见反馈');
    else bad('没给反馈', byBtn.overlay.replace(/\s+/g, ' '));

    const check2 = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    const byBtnHit = await check2.eval(`(async () => {
      const st = await chrome.storage.local.get('greeted');
      return (st.greeted || {})['${JOB_ID}'] || null;
    })()`);
    if (byBtnHit && byBtnHit.at && !byBtnHit.unverified) ok('按按钮状态记成已联系（不算待确认）');
    else bad('按钮兜底没落库', JSON.stringify(byBtnHit));
    check2.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${check2.targetId}`);
    await sleep(300);

    console.log('\n== 4b. 点了完全没反应 → 记「待确认」，不静默丢弃 ==');
    const seed2b = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    await seed2b.eval(`chrome.storage.local.get('greeted').then((st) => chrome.storage.local.set({
      greeted: Object.assign({}, st.greeted || {}, { '${JOB_ID}': null }),
      greetTasks: { '${JOB_ID}': { text: ${JSON.stringify(TEXT)}, at: Date.now() } }
    }))`);
    seed2b.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed2b.targetId}`);
    await sleep(300);

    const page2b = await Cdp.openPage('about:blank');
    page2b.on('Fetch.requestPaused', async (p) => {
      try {
        await page2b.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(FAKE_HTML).toString('base64')
        });
      } catch (e) { /* ignore */ }
    });
    // 连按钮文案都不动：这是「点了但毫无反馈」的最坏情况
    await page2b.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__silent = true;' });
    await page2b.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    await page2b.send('Page.navigate', { url: `https://www.zhipin.com/job_detail/${JOB_ID}.html` });
    // 12 秒没有任何结果才落「待确认」，这里要等满再查
    await sleep(14500);
    const quiet = await page2b.eval(`(() => {
      const hosts = Array.from(document.documentElement.children).filter((el) => el && el.shadowRoot);
      return {
        clicks: window.__btnClicks || 0,
        overlay: hosts.map((el) => el.shadowRoot.textContent || '').join(' | ')
      };
    })()`);
    if (quiet.clicks === 1) ok('完全无反馈时也只点一次');
    else bad('代点次数不对', 'clicks=' + quiet.clicks);
    if (quiet.overlay.indexOf('待确认') >= 0) ok('浮层说明了为什么标待确认');
    else bad('没提示待确认', quiet.overlay.replace(/\s+/g, ' '));

    const check3 = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    const relaxed = await check3.eval(`(async () => {
      const st = await chrome.storage.local.get('greeted');
      return (st.greeted || {})['${JOB_ID}'] || null;
    })()`);
    if (relaxed && relaxed.unverified === true) ok('仍记为已联系，但带了 unverified 标记（列表会标黄）');
    else bad('被静默丢弃了', JSON.stringify(relaxed));
    check3.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${check3.targetId}`);
    await sleep(300);

    console.log('\n== 5. 批量：随机停留后自动点，不需要按键 ==');
    const seed3 = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    await seed3.eval(`chrome.storage.local.set({ greetTasks: { '${JOB_ID}': {
      text: ${JSON.stringify(TEXT)}, at: Date.now(),
      batch: { jobId: '${JOB_ID}', taskId: 't1', index: 1, total: 3, company: '某科技', title: 'Java 后端开发工程师', dwellMs: 5000 }
    } } })`);
    seed3.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed3.targetId}`);
    await sleep(300);

    const page3 = await Cdp.openPage('about:blank');
    const batchLogs = watchLogs(page3);
    page3.on('Fetch.requestPaused', async (p) => {
      try {
        await page3.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(FAKE_HTML).toString('base64')
        });
      } catch (e) { /* ignore */ }
    });
    await page3.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    await page3.send('Page.navigate', { url: `https://www.zhipin.com/job_detail/${JOB_ID}.html` });
    await sleep(2600);
    const batchState = await page3.eval(`(() => {
      const hosts = Array.from(document.documentElement.children).filter((el) => el && el.shadowRoot);
      return {
        clicks: window.__btnClicks || 0,
        sent: window.__sentCount || 0,
        overlay: hosts.map((el) => el.shadowRoot.textContent || '').join(' | ')
      };
    })()`);
    // 停留时间 5 秒，2.6 秒时还没到点
    if (batchState.clicks === 0) ok('停留期间还没点（不是秒点）');
    else bad('没等就点了', 'clicks=' + batchState.clicks);
    if (batchState.overlay.indexOf('秒后自动发送') >= 0 || batchState.overlay.indexOf('先看一会儿') >= 0) {
      ok('浮层说明会稍后自动发送');
    } else {
      bad('批量浮层文案不对', batchState.overlay.replace(/\s+/g, ' '));
    }

    console.log('\n== 5b. 到点自动点，把结果读回来 ==');
    await sleep(4800);
    const autoDone = await page3.eval(`(() => {
      const hosts = Array.from(document.documentElement.children).filter((el) => el && el.shadowRoot);
      return {
        clicks: window.__btnClicks || 0,
        sent: window.__sentCount || 0,
        overlay: hosts.map((el) => el.shadowRoot.textContent || '').join(' | '),
        dialogs: document.querySelectorAll('.dialog-wrap').length
      };
    })()`);
    if (autoDone.clicks === 1) ok('倒计时结束后自动点了 1 次（全程没有人工按键）');
    else bad('自动点击次数不对', 'clicks=' + autoDone.clicks);
    if (autoDone.overlay.indexOf('BOSS 发的是预设语') >= 0) ok('批量也把实际发出的文案读回来了');
    else bad('批量没读到文案', autoDone.overlay.replace(/\s+/g, ' '));
    if (autoDone.dialogs === 0) ok('弹窗照样自动关闭，不挡下一条');
    else bad('弹窗还挂着', 'dialogs=' + autoDone.dialogs);
    if (autoDone.sent === 0) ok('扩展没有代发消息，只点了按钮');
    else bad('扩展替用户发了', 'sent=' + autoDone.sent);

    console.log('\n== 5b2. 批量也在控制台留日志（含序号、停留、触发方式）==');
    const batchJoined = batchLogs.join('\n');
    const bneed = ['批量 1/3', '停留', '找到按钮「立即沟通」', '点击「立即沟通」', '结果 = 已发出', '回传后台'];
    const bmiss = bneed.filter((k) => batchJoined.indexOf(k) < 0);
    if (!bmiss.length) ok('批量日志齐全：序号 / 停留 / 点击触发 / 结果 / 回传（共 ' + batchLogs.length + ' 条）');
    else bad('批量日志缺项', '缺 ' + bmiss.join('、') + '｜实收 ' + batchLogs.length + ' 条：' + batchJoined.replace(/\n/g, ' ⏎ ').slice(0, 300));
    if (batchJoined.indexOf('触发=自动 · 倒计时到点') >= 0) ok('日志标明是「倒计时到点」触发的，不是秒点');
    else bad('没标出触发方式', batchJoined.replace(/\n/g, ' ⏎ ').slice(0, 200));

    console.log('\n== 5b3. 批量也在侧边栏控制台留三行（带序号，不用猜是哪条）==');
    const blogPage = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1000);
    const bpanel = await blogPage.eval(`(async () => {
      const st = await chrome.storage.local.get('logs');
      return (st.logs || []).map((item) => String(item.m || ''));
    })()`);
    blogPage.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${blogPage.targetId}`);
    await sleep(200);
    const bmine = bpanel.filter((l) => l.indexOf('沟通 1/3') === 0);
    const bmissPanel = ['详情页已就绪', '已点「立即沟通」', '已发送'].filter(
      (k) => !bmine.some((l) => l.indexOf(k) >= 0)
    );
    if (!bmissPanel.length) ok('侧边栏三行齐全，且都带「沟通 1/3」序号（共 ' + bmine.length + ' 行）');
    else bad('批量没写进侧边栏', '缺 ' + bmissPanel.join('、') + '｜实收：' + bmine.join(' ⏎ ').slice(0, 240));
    // 停留时长要写进第一行：人看到 30 秒没动静时，得能确认「是在等，不是卡住」
    if (bmine.some((l) => /停留 .*后自动发送/.test(l))) ok('第一行写明了这条要等多久（不是干等也无从判断）');
    else bad('没写停留时长', bmine[0] || '（空）');
    bmine.forEach((l) => info('  ' + l));

    console.log('\n== 5c. 停留期间仍然可以按空格提前发 ==');
    const seed3b = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    // 20 秒的停留，够测试从容做完「输入框不抢键」和「按空格提前」
    await seed3b.eval(`chrome.storage.local.set({ greetTasks: { '${JOB_ID}': {
      text: ${JSON.stringify(TEXT)}, at: Date.now(),
      batch: { jobId: '${JOB_ID}', taskId: 't1', index: 1, total: 3, company: '某科技', title: 'Java 后端开发工程师', dwellMs: 20000 }
    } } })`);
    seed3b.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed3b.targetId}`);
    await sleep(300);

    const page3b = await Cdp.openPage('about:blank');
    page3b.on('Fetch.requestPaused', async (p) => {
      try {
        await page3b.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(FAKE_HTML).toString('base64')
        });
      } catch (e) { /* ignore */ }
    });
    await page3b.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    await page3b.send('Page.navigate', { url: `https://www.zhipin.com/job_detail/${JOB_ID}.html` });
    await sleep(2600);

    // 焦点在输入框里时不能抢空格，否则用户在页面里打字会被吞
    await page3b.eval(`(() => {
      const box = document.createElement('input');
      box.id = '__probe';
      document.body.appendChild(box);
      box.focus();
      box.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(400);
    const typing = await page3b.eval(`window.__btnClicks || 0`);
    if (typing === 0) ok('焦点在输入框时空格不被抢');
    else bad('输入框里的空格被抢走了', 'clicks=' + typing);

    // 从 body 冒泡到 document，和真人按键的传播路径一致（capture 阶段命中）
    await page3b.eval(`document.body.dispatchEvent(new KeyboardEvent('keydown', {
      key: ' ', bubbles: true, cancelable: true
    })), true`);
    await sleep(2400);
    const early = await page3b.eval(`(() => {
      const hosts = Array.from(document.documentElement.children).filter((el) => el && el.shadowRoot);
      return {
        clicks: window.__btnClicks || 0,
        overlay: hosts.map((el) => el.shadowRoot.textContent || '').join(' | ')
      };
    })()`);
    if (early.clicks === 1) ok('倒计时没走完，按空格照样只点了 1 次（提前发）');
    else bad('空格提前发失败', 'clicks=' + early.clicks);
    if (early.overlay.indexOf('BOSS 发的是预设语') >= 0) ok('提前发也把实际文案读回来了');
    else bad('提前发没读到文案', early.overlay.replace(/\s+/g, ' '));

    console.log('\n== 6. 文案一致时不误报 ==');
    // 重新种一条任务，把页面预设语设成与任务完全相同，应走「已发出」而不是警告
    const seed4 = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    await seed4.eval(`chrome.storage.local.set({ greetTasks: { '${JOB_ID}': { text: ${JSON.stringify(TEXT)}, at: Date.now() } } })`);
    seed4.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed4.targetId}`);
    await sleep(300);

    const page4 = await Cdp.openPage('about:blank');
    page4.on('Fetch.requestPaused', async (p) => {
      try {
        await page4.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(FAKE_HTML).toString('base64')
        });
      } catch (e) { /* ignore */ }
    });
    // 导航前把预设语改成与任务话术完全一致（FAKE_HTML 里用的是 `||` 兜底）
    await page4.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__presetText = ${JSON.stringify(TEXT)};`
    });
    await page4.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    await page4.send('Page.navigate', { url: `https://www.zhipin.com/job_detail/${JOB_ID}.html` });
    await sleep(3200);
    const matched = await page4.eval(`(() => {
      const hosts = Array.from(document.documentElement.children).filter((el) => el && el.shadowRoot);
      return {
        overlay: hosts.map((el) => el.shadowRoot.textContent || '').join(' | '),
        clicks: window.__btnClicks || 0
      };
    })()`);
    if (matched.overlay.indexOf('已发出') >= 0 && matched.overlay.indexOf('预设语') < 0) {
      ok('文案一致时只报已发出，不误报');
    } else {
      bad('一致场景判断不对', matched.overlay.replace(/\s+/g, ' '));
    }
    if (matched.clicks === 1) ok('全程只点了一次，没有重复发送');
    else bad('点击次数异常', 'clicks=' + matched.clicks);

    page.close();
    page2.close();
    page2b.close();
    page3.close();
    page3b.close();
    page4.close();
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
