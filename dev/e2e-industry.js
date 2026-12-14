#!/usr/bin/env node
/**
 * dev/e2e-industry.js — 行业筛选端到端验证
 *
 * 验的是「下拉选项从哪来、脏值会不会分裂成两项、和别的筛选能不能叠加」：
 *   数据里的 industry → 按条数排序的选项 → 选中只留该行业 → 与收藏并列叠加
 *
 * 不用单测的原因和 e2e-fav 一样：没有算法，全是 DOM + storage。
 * 几个必查的坑：带多余空格的行业被当成两个选项、「未标注」和「全部」混为一谈、
 * 叠加筛选时前面那个条件被后一个覆盖。
 *
 * 跑法：node dev/e2e-industry.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9422;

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

const BASE = {
  salary: '30-45K',
  salaryStatus: 'ok',
  salaryMin: 30,
  salaryMax: 45,
  experience: '5-10年',
  education: '本科',
  skills: ['Java'],
  description: '负责后端开发，熟悉 Java、MySQL',
  crawlTime: Date.now()
};

// 五条正好覆盖四种情况：正常 / 带多余空格 / 第二种行业 / 收藏的那个 / 老数据缺字段
const JOBS = [
  Object.assign({}, BASE, {
    id: 'ind-1', title: 'Java 后端（互联网）', company: '甲公司',
    location: '深圳·南山区', industry: '互联网'
  }),
  Object.assign({}, BASE, {
    id: 'ind-2', title: 'Java 后端（空格脏值）', company: '乙公司',
    location: '深圳·宝安区', industry: '  互联网   '
  }),
  Object.assign({}, BASE, {
    id: 'ind-3', title: '算法工程师', company: '丙公司',
    location: '杭州·余杭区', industry: '人工智能'
  }),
  Object.assign({}, BASE, {
    id: 'ind-4', title: '电商运营系统开发', company: '丁公司',
    location: '深圳·南山区', industry: '电子商务'
  }),
  Object.assign({}, BASE, {
    id: 'ind-5', title: '早期采集的岗位', company: '戊公司',
    location: '广州·天河区'
  })
];

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-ind-' + Date.now());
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
        jobs: ${JSON.stringify(JOBS)},
        favorites: { 'ind-1': 1765700000000 }
      });
      return { ok: true };
    })()`);
    info('已写入 5 条岗位（互联网 2 / 人工智能 1 / 电子商务 1 / 缺字段 1）');
    seed.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed.targetId}`);
    await sleep(500);

    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);

    console.log('\n== 1. 下拉选项来自数据，脏值已归一 ==');
    const opts = await dash.eval(`(() => {
      const s = document.getElementById('filterIndustry');
      return {
        exists: !!s,
        rows: document.querySelectorAll('#tableWrap tbody tr').length,
        values: Array.from(s.options).map((o) => o.value),
        texts: Array.from(s.options).map((o) => o.textContent)
      };
    })()`);
    if (opts.exists) ok('筛选栏里有行业下拉');
    else bad('行业下拉不存在');
    if (opts.rows === 5) ok('未筛选时 5 条全在');
    else bad('初始条数不对', 'rows=' + opts.rows);

    info('选项：' + opts.texts.join(' | '));
    if (opts.texts[0] === '全部行业' && opts.values[0] === '') ok('第一项是「全部行业」且 value 为空');
    else bad('首项不是全部行业', JSON.stringify(opts));

    const want = ['互联网（2）', '人工智能（1）', '电子商务（1）', '未标注（1）'];
    const missing = want.filter((t) => opts.texts.indexOf(t) === -1);
    if (missing.length === 0) ok('四个选项齐全，带多余空格的那条并进了「互联网（2）」');
    else bad('选项缺失或脏值没归一', 'missing=' + JSON.stringify(missing));

    if (opts.texts.indexOf('互联网（1）') === -1) ok('没有多长出「互联网（1）」这种分裂项');
    else bad('脏值被当成另一个行业', JSON.stringify(opts.texts));

    if (opts.texts[1] === '互联网（2）') ok('按命中条数降序，最多的排在最前');
    else bad('没用条数排序', opts.texts[1]);

    // 四个下拉 + 搜索 + 提示 + 复位按钮都挤在一条 flex 里，宽度不够会换行，
    // 留一张图便于核对没被挤变形（数据页本身按 1280 宽设计）
    await dash.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    const shotDir = path.join(__dirname, 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    const shot = await dash.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'filter-industry.png'), Buffer.from(shot.data, 'base64'));
    info('筛选栏截图 → dev/shots/filter-industry.png');

    console.log('\n== 2. 选中某行业，只留该行业 ==');
    await dash.eval(`(() => {
      const s = document.getElementById('filterIndustry');
      s.value = '人工智能';
      s.dispatchEvent(new Event('change'));
    })()`);
    await sleep(400);
    const one = await dash.eval(`({
      rows: document.querySelectorAll('#tableWrap tbody tr').length,
      title: (document.querySelector('#tableWrap td.title') || {}).textContent || '',
      note: document.getElementById('previewNote').textContent,
      reset: !document.getElementById('filterReset').hidden
    })`);
    if (one.rows === 1) ok('筛出 1 条');
    else bad('条数不对', 'rows=' + one.rows);
    if (one.title.indexOf('算法工程师') >= 0) ok('筛出来的正是该行业那条：' + one.title.trim());
    else bad('筛错了', one.title);
    if (one.note.indexOf('人工智能') >= 0 && one.note.indexOf('从 5 条中筛选') >= 0) {
      ok('口径写明「从 5 条中筛选 · 人工智能」');
    } else {
      bad('口径没写清', one.note);
    }
    if (one.reset) ok('「清除筛选」按钮出现');

    console.log('\n== 3. 「未标注」只认缺字段的老数据 ==');
    await dash.eval(`(() => {
      const s = document.getElementById('filterIndustry');
      s.value = '__none__';
      s.dispatchEvent(new Event('change'));
    })()`);
    await sleep(400);
    const none = await dash.eval(`({
      rows: document.querySelectorAll('#tableWrap tbody tr').length,
      title: (document.querySelector('#tableWrap td.title') || {}).textContent || '',
      note: document.getElementById('previewNote').textContent
    })`);
    if (none.rows === 1 && none.title.indexOf('早期采集') >= 0) ok('筛出且只筛出缺 industry 的那条');
    else bad('未标注筛选不对', JSON.stringify(none));
    if (none.note.indexOf('行业未标注') >= 0) ok('口径写成「行业未标注」，不是空白');
    else bad('未标注没写进口径', none.note);

    console.log('\n== 4. 与收藏筛选叠加（不是覆盖）==');
    await dash.eval(`(() => {
      const s = document.getElementById('filterIndustry');
      s.value = '互联网';
      s.dispatchEvent(new Event('change'));
      const f = document.getElementById('filterFav');
      f.value = '1';
      f.dispatchEvent(new Event('change'));
    })()`);
    await sleep(500);
    const both = await dash.eval(`({
      rows: document.querySelectorAll('#tableWrap tbody tr').length,
      title: (document.querySelector('#tableWrap td.title') || {}).textContent || '',
      note: document.getElementById('previewNote').textContent,
      industry: document.getElementById('filterIndustry').value,
      fav: document.getElementById('filterFav').value
    })`);
    if (both.rows === 1 && both.title.indexOf('互联网）') >= 0) {
      ok('互联网 2 条 + 只看已收藏 → 1 条（两个条件是交集）');
    } else {
      bad('叠加结果不对', JSON.stringify(both));
    }
    if (both.note.indexOf('互联网') >= 0 && both.note.indexOf('只看已收藏') >= 0) {
      ok('口径同时列出两个条件：' + both.note.slice(0, 60));
    } else {
      bad('口径漏了某个条件', both.note);
    }
    if (both.industry === '互联网' && both.fav === '1') ok('两个下拉都保持选中态');

    console.log('\n== 5. 清除筛选一次复位 ==');
    await dash.eval(`document.getElementById('filterReset').click()`);
    await sleep(500);
    const reset = await dash.eval(`({
      rows: document.querySelectorAll('#tableWrap tbody tr').length,
      industry: document.getElementById('filterIndustry').value,
      fav: document.getElementById('filterFav').value,
      hidden: document.getElementById('filterReset').hidden,
      note: document.getElementById('previewNote').textContent
    })`);
    if (reset.rows === 5) ok('5 条全部回来');
    else bad('复位后条数不对', 'rows=' + reset.rows);
    if (reset.industry === '' && reset.fav === '') ok('两个下拉都回到默认');
    else bad('下拉没复位', JSON.stringify(reset));
    if (reset.hidden) ok('「清除筛选」自身隐藏');
    else bad('清除后按钮还在');
    if (reset.note.indexOf('互联网') === -1) ok('口径里的筛选条件已清掉');

    console.log('\n== 6. 无异常 ==');
    const errors = await dash.eval(`window.__errs || 0`);
    if (!errors) ok('数据页无未捕获异常');
    else bad('有未捕获异常', errors);

    console.log('\n=== ' + (fails ? 'FAIL ' + fails : '全部通过') + ' ===');
  } catch (error) {
    console.log('\n  ERROR ' + (error && error.message));
    fails++;
  } finally {
    cleanup();
  }
  process.exit(fails ? 1 : 0);
})();
