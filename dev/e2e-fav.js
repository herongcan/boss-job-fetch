#!/usr/bin/env node
/**
 * dev/e2e-fav.js — 收藏链路端到端验证
 *
 * 验的是「两个扩展页之间靠 storage 联动」这件事：
 *   侧栏详情层点收藏 → favorites 落库 → 数据页不用刷新就长出星标 → 筛选能筛出来
 *
 * 为什么不用单测：这里没有业务算法，全是 DOM + storage 事件。
 * 分段验「点了没反应」「存了但列表不认」这两类最容易漏的错。
 *
 * 跑法：node dev/e2e-fav.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9419;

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

const JOB_FAV = {
  id: 'fav-1',
  title: 'Java 后端开发工程师',
  company: '某科技',
  salary: '30-45K',
  salaryStatus: 'ok',
  salaryMin: 30,
  salaryMax: 45,
  location: '深圳·南山区',
  experience: '5-10年',
  education: '本科',
  skills: ['Java', 'Spring Boot'],
  description: '负责后端系统设计与开发，熟悉 Java、Spring Boot、MySQL',
  crawlTime: Date.now()
};

const OTHER_JOBS = [
  Object.assign({}, JOB_FAV, { id: 'other-1', title: '前端开发工程师', company: '甲公司' }),
  Object.assign({}, JOB_FAV, { id: 'other-2', title: '测试开发工程师', company: '乙公司' })
];

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-fav-' + Date.now());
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

    // 等 service worker 起来，否则首屏 getJobs 可能拿不到
    let sw = null;
    for (let i = 0; i < 15 && !sw; i++) {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      sw = list.find((t) => t.type === 'service_worker' && t.url.includes(EXT));
      if (!sw) await sleep(400);
    }
    if (sw) ok('service worker 已启动');
    else bad('找不到 service worker');

    // ---- 造数据 ----
    const seed = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    await seed.eval(`(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        jobs: ${JSON.stringify([JOB_FAV].concat(OTHER_JOBS))},
        favorites: {}
      });
      return { ok: true };
    })()`);
    info('已写入 3 条岗位，favorites 初始为空');
    seed.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed.targetId}`);
    await sleep(500);

    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);
    const panel = await Cdp.openPage(`chrome-extension://${EXT}/panel.html`);
    await sleep(1200);

    console.log('\n== 1. 详情层出现收藏按钮 ==');
    // 数据页点「详情」写的就是这个键，这里直接写等价于点了一次详情
    await panel.eval(`chrome.storage.local.set({ detailJob: { job: ${JSON.stringify(JOB_FAV)} } })`);
    await sleep(600);
    const opened = await panel.eval(`({
      visible: !document.getElementById('detailLayer').hidden,
      text: document.getElementById('detailFav').textContent,
      on: document.getElementById('detailFav').classList.contains('on'),
      disabled: document.getElementById('detailFav').disabled
    })`);
    if (opened.visible) ok('详情层已打开');
    else bad('详情层没打开（detailJob 没被消费）');
    if (opened.text.indexOf('收藏') >= 0 && !opened.on && !opened.disabled) ok('按钮初始是未收藏态：' + opened.text);
    else bad('初始状态不对', JSON.stringify(opened));

    console.log('\n== 2. 点一下：落库 + 按钮变已收藏 ==');
    await panel.eval(`document.getElementById('detailFav').click()`);
    await sleep(500);
    const afterFav = await panel.eval(`(async () => {
      const st = await chrome.storage.local.get('favorites');
      return {
        favs: st.favorites || {},
        text: document.getElementById('detailFav').textContent,
        on: document.getElementById('detailFav').classList.contains('on')
      };
    })()`);
    if (afterFav.favs['fav-1']) ok('favorites 里写入了 fav-1（时间戳 ' + afterFav.favs['fav-1'] + '）');
    else bad('没写进 favorites', JSON.stringify(afterFav.favs));
    if (afterFav.text.indexOf('已收藏') >= 0 && afterFav.on) ok('按钮变「' + afterFav.text + '」并带上高亮态');
    else bad('按钮状态没变', JSON.stringify(afterFav));

    console.log('\n== 3. 数据页不刷新就跟着变 ==');
    const dashLive = await dash.eval(`({
      star: !!document.querySelector('#tableWrap td.title .star'),
      favLabel: document.getElementById('filterFav').options[1].textContent,
      rows: document.querySelectorAll('#tableWrap tbody tr').length
    })`);
    if (dashLive.star) ok('列表行首出现星标（没有刷新页面）');
    else bad('列表没有实时更新星标（storage.onChanged 没接上）');
    if (/只看已收藏（1）/.test(dashLive.favLabel)) ok('筛选项带上计数：' + dashLive.favLabel);
    else bad('筛选项计数不对', dashLive.favLabel);
    if (dashLive.rows === 3) ok('未筛选时仍是全部 3 条');

    console.log('\n== 4. 只看已收藏 ==');
    await dash.eval(`(() => {
      const s = document.getElementById('filterFav');
      s.value = '1';
      s.dispatchEvent(new Event('change'));
    })()`);
    await sleep(400);
    const filtered = await dash.eval(`({
      rows: document.querySelectorAll('#tableWrap tbody tr').length,
      title: (document.querySelector('#tableWrap td.title') || {}).textContent || '',
      note: document.getElementById('previewNote').textContent,
      resetVisible: !document.getElementById('filterReset').hidden
    })`);
    if (filtered.rows === 1) ok('筛出 1 条已收藏');
    else bad('筛选条数不对', 'rows=' + filtered.rows);
    if (filtered.title.indexOf('Java 后端') >= 0) ok('筛出来的正是收藏的那条：' + filtered.title.trim());
    else bad('筛出来的不是收藏那条', filtered.title);
    if (filtered.note.indexOf('只看已收藏') >= 0) ok('标题栏写明筛选条件：' + filtered.note.slice(0, 40));
    else bad('筛选条件没写进口径说明', filtered.note);
    if (filtered.resetVisible) ok('「清除筛选」按钮出现');

    console.log('\n== 5. 取消收藏：星标消失、筛选自动收回 ==');
    await panel.eval(`document.getElementById('detailFav').click()`);
    await sleep(600);
    const afterUnfav = await panel.eval(`(async () => {
      const st = await chrome.storage.local.get('favorites');
      return { favs: st.favorites || {}, text: document.getElementById('detailFav').textContent };
    })()`);
    if (!afterUnfav.favs['fav-1']) ok('favorites 里已删掉 fav-1');
    else bad('取消收藏没落库', JSON.stringify(afterUnfav.favs));
    if (afterUnfav.text.indexOf('☆') >= 0) ok('面板按钮回到未收藏态：' + afterUnfav.text);

    const dashAfter = await dash.eval(`({
      star: !!document.querySelector('#tableWrap td.title .star'),
      rows: document.querySelectorAll('#tableWrap tbody tr').length,
      value: document.getElementById('filterFav').value,
      optionDisabled: document.getElementById('filterFav').options[1].disabled
    })`);
    if (!dashAfter.star) ok('列表星标已消失');
    else bad('星标还在');
    if (dashAfter.rows === 3 && dashAfter.value === '' && dashAfter.optionDisabled) {
      ok('筛选自动收回，3 条重新可见（没留一个不可用的筛选条件）');
    } else {
      bad('取消收藏后筛选没收回', JSON.stringify(dashAfter));
    }

    console.log('\n== 6. 无异常 ==');
    const errors = await dash.eval(`window.__errs || 0`);
    if (!errors) ok('数据页无未捕获异常');
    const panelErrors = await panel.eval(`window.__errs || 0`);
    if (!panelErrors) ok('面板无未捕获异常');

    console.log('\n=== ' + (fails ? 'FAIL ' + fails : '全部通过') + ' ===');
  } catch (error) {
    console.log('\n  ERROR ' + (error && error.message));
    fails++;
  } finally {
    cleanup();
  }
  process.exit(fails ? 1 : 0);
})();
