#!/usr/bin/env node
/**
 * dev/e2e-autosave.js — 「边刷边存」开关的端到端验证
 *
 * 这个开关的承诺很具体：
 *   1. 默认开启：翻 BOSS 列表（接口数据经 window.postMessage 转到 content.js）自动入库；
 *   2. 关掉后：浏览采到的岗位不再写入数据页，且不把 seen 记脏——重新打开还能入库；
 *   3. 手动提取 / 补全 JD（source=manual）是明确动作，开关关着也要照常入库；
 *   4. 侧边栏复选框反映 storage，切换即时写 storage 并给控制台日志。
 *
 * 跑法：node dev/e2e-autosave.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9428;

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
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || 'eval error');
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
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

const LIST_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>BOSS直聘</title></head>
<body><div class="job-list">列表页</div></body></html>`;

(() => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-autosave-' + Date.now());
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

  (async () => {
    await waitCdp();

    const zhipin = await Cdp.openPage('about:blank');
    zhipin.on('Fetch.requestPaused', async (p) => {
      try {
        await zhipin.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(LIST_HTML).toString('base64')
        });
      } catch (e) { /* ignore */ }
    });
    await zhipin.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    await zhipin.send('Page.navigate', { url: 'https://www.zhipin.com/web/geek/job?query=java' });
    await sleep(1800);

    const driver = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1000);
    // 基线：清空岗位与开关，确认默认值生效
    await driver.eval(`chrome.storage.local.set({ jobs: [] }).then(() => chrome.storage.local.remove(['autoSave', 'logs']))`);
    await sleep(300);

    const readJobs = () => driver.eval(`chrome.storage.local.get('jobs').then((d) => (d.jobs || []).map((j) => j.id))`);
    const post = (jobs, source) => zhipin.eval(`window.postMessage(${JSON.stringify({ __bzpCollector: true, type: 'jobs', source: source, jobs: jobs })}, '*'); 'posted'`);
    const sample = (id) => ({
      id: id, title: 'Java 后端开发工程师', salary: '30-45K', company: '测试科技有限公司',
      location: '深圳', url: `https://www.zhipin.com/job_detail/${id}.html`, source: 'api'
    });
    const waitJobs = async (pred, ms) => {
      const t0 = Date.now();
      let ids = [];
      while (Date.now() - t0 < (ms || 3000)) {
        ids = await readJobs();
        if (pred(ids)) return ids;
        await sleep(120);
      }
      return ids;
    };

    console.log('\n== 1. 默认开启：浏览采到的岗位自动入库 ==');
    await post([sample('auto1')], 'api-fetch');
    let ids = await waitJobs((list) => list.includes('auto1'), 3000);
    if (ids.includes('auto1')) ok('未设置开关时自动入库（默认开）');
    else bad('默认开启时没入库', JSON.stringify(ids));

    console.log('\n== 2. 关掉后：浏览采集不再入库，但手动仍入库 ==');
    await driver.eval(`chrome.storage.local.set({ autoSave: false })`);
    await sleep(300);
    await post([sample('auto2')], 'api-fetch');
    await sleep(900);
    ids = await readJobs();
    if (!ids.includes('auto2')) ok('autoSave=false 时浏览采到的岗位没写入');
    else bad('关闭后仍入库了', JSON.stringify(ids));
    if (ids.includes('auto1')) ok('已有数据原样保留');
    else bad('已有数据被清掉', JSON.stringify(ids));

    await post([sample('manual1')], 'manual');
    ids = await waitJobs((list) => list.includes('manual1'), 3000);
    if (ids.includes('manual1')) ok('source=manual 不受开关影响，照常入库');
    else bad('手动来源被误挡', JSON.stringify(ids));

    console.log('\n== 3. 重新打开后：之前没入库的还能正常入库（seen 没记脏）==');
    await driver.eval(`chrome.storage.local.set({ autoSave: true })`);
    await sleep(300);
    await post([sample('auto3')], 'api-fetch');
    ids = await waitJobs((list) => list.includes('auto3'), 3000);
    if (ids.includes('auto3')) ok('重新开启后新采的岗位正常入库');
    else bad('重新开启后没入库', JSON.stringify(ids));
    await post([sample('auto2')], 'api-fetch');
    ids = await waitJobs((list) => list.includes('auto2'), 3000);
    if (ids.includes('auto2')) ok('关闭期间遇到过的同一条，重开后仍能入库（没被 seen 吞掉）');
    else bad('关闭期间被 seen 记脏了', JSON.stringify(ids));

    console.log('\n== 4. 侧边栏开关：默认选中、切换写 storage 并出日志 ==');
    const panel = await Cdp.openPage(`chrome-extension://${EXT}/panel.html`);
    await sleep(1400);
    const ui0 = await panel.eval(`(() => {
      const el = document.getElementById('autoSave');
      return { exists: !!el, checked: el && el.checked, label: el && el.parentElement.textContent.trim() };
    })()`);
    if (ui0.exists && ui0.checked) ok('面板有「边刷边存」开关，默认勾选');
    else bad('开关缺失或默认没选中', JSON.stringify(ui0));
    if (ui0.label && ui0.label.indexOf('边刷边存') === 0) ok('文案以「边刷边存」开头：' + ui0.label);
    else bad('开关文案不对', ui0.label);

    const off = await panel.eval(`(async () => {
      const el = document.getElementById('autoSave');
      el.click();
      await new Promise((r) => setTimeout(r, 400));
      const d = await chrome.storage.local.get(['autoSave', 'logs']);
      return { stored: d.autoSave, checked: el.checked, log: (d.logs || []).map((l) => l.m || '').join('|') };
    })()`);
    if (off.stored === false && off.checked === false) ok('取消勾选 → storage.autoSave = false');
    else bad('取消勾选没写 storage', JSON.stringify(off));
    if (off.log.indexOf('边刷边存') >= 0) ok('控制台给出关闭提示');
    else bad('没有日志', off.log);

    const on = await panel.eval(`(async () => {
      const el = document.getElementById('autoSave');
      el.click();
      await new Promise((r) => setTimeout(r, 400));
      const d = await chrome.storage.local.get(['autoSave', 'logs']);
      return { stored: d.autoSave, checked: el.checked };
    })()`);
    if (on.stored === true && on.checked === true) ok('重新勾选 → storage.autoSave = true');
    else bad('重新勾选没写 storage', JSON.stringify(on));

    panel.close();
    driver.close();
    zhipin.close();
  })().catch((error) => {
    fails++;
    console.log('\nFAIL 运行异常：' + (error && error.stack ? error.stack : error));
  }).finally(() => {
    console.log('\n' + (fails === 0 ? '全部通过' : fails + ' 项失败'));
    try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
    process.exit(fails === 0 ? 0 : 1);
  });
})();
