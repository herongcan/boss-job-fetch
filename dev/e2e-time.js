#!/usr/bin/env node
/**
 * dev/e2e-time.js — 上线/下架时间（近似口径）的端到端验证
 *
 * BOSS 不提供精确发布/下架时间，这里验的是近似方案：
 *   1. 数据页「时间」列：首次发现日期 + BOSS 发布粗标签（一周内/超一周）
 *   2. 已下架行：下架发现日期 + 上次确认在招日期（区间），tooltip 说明口径
 *   3. 按时间排序（首次发现），CSV 导出带新字段且标签翻译成可读文案
 *   4. saveJobs 合并：首次发现时间不被后来的采集覆盖；发布标签成对写 publishHintAt
 *
 * 跑法：node dev/e2e-time.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9431;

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

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const mkJob = (id, extra) => Object.assign({
  id: id,
  title: '岗位 ' + id,
  company: '公司 ' + id,
  salary: '30-45K',
  salaryStatus: 'ok',
  salaryMin: 30,
  salaryMax: 45,
  location: '深圳·南山区',
  description: '负责后端系统设计与开发，熟悉 Java、Spring Boot、MySQL',
  url: 'https://www.zhipin.com/job_detail/' + id + '.html'
}, extra || {});

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-time-' + Date.now());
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

    const seed = [
      mkJob('t1', { crawlTime: iso(NOW - 3 * 86400000), publishHint: 'new', publishHintAt: iso(NOW - 2 * 86400000) }),
      mkJob('t2', { crawlTime: iso(NOW - 12 * 86400000), publishHint: 'recruiting', publishHintAt: iso(NOW - 2 * 86400000) }),
      mkJob('t3', {
        crawlTime: iso(NOW - 8 * 86400000),
        aliveAt: NOW - 4 * 86400000,
        closedAt: NOW - 1 * 86400000,
        closedReason: 'closed-text'
      }),
      mkJob('t4', { crawlTime: iso(NOW - 1 * 86400000), closedAt: NOW - 12 * 3600000, closedReason: 'http-404' })
    ];

    const seedPage = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(900);
    await seedPage.eval(`(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(seed)},
        profile: { titles: ['Java 后端'], city: '深圳', salaryMin: 25, salaryMax: 40, coreSkills: ['Java'], years: 8, education: '本科' },
        profileVersion: 3
      });
      return true;
    })()`);
    seedPage.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seedPage.targetId}`);
    await sleep(400);

    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1400);

    console.log('\n== 1. 默认视图：时间列 = 首次发现 + 发布粗标签 ==');
    {
      const view = await dash.eval(`(() => {
        const cell = (id) => {
          const el = document.querySelector('tr[data-row="' + id + '"] td.time-cell');
          return el ? {
            text: el.textContent.replace(/\\s+/g, ' ').trim(),
            titles: Array.from(el.querySelectorAll('[title]')).map((n) => n.getAttribute('title')).join(' | ')
          } : null;
        };
        return {
          head: Array.from(document.querySelectorAll('#tableWrap thead th')).map((th) => th.textContent.trim()),
          rows: document.querySelectorAll('#tableWrap tbody tr[data-row]').length,
          t1: cell('t1'),
          t2: cell('t2')
        };
      })()`);
      if (view.head.indexOf('时间') !== -1) ok('表头有「时间」列');
      else bad('表头缺时间列', JSON.stringify(view.head));
      if (view.rows === 2) ok('默认隐藏已下架：只展示 t1 / t2 两条');
      else bad('默认行数不对', String(view.rows));
      if (view.t1 && view.t1.text.indexOf('发现 ') !== -1 && view.t1.text.indexOf('一周内') !== -1) ok('t1：发现日期 + 一周内 → ' + view.t1.text);
      else bad('t1 时间列不对', JSON.stringify(view.t1));
      if (view.t2 && view.t2.text.indexOf('超一周') !== -1) ok('t2：超一周标签 → ' + view.t2.text);
      else bad('t2 时间列不对', JSON.stringify(view.t2));
      if (view.t1 && view.t1.titles.indexOf('不等于 BOSS 发布时间') !== -1) ok('tooltip 区分了「首次发现」与 BOSS 发布时间');
      else bad('首次发现 tooltip 缺口径', view.t1 && view.t1.titles);
      if (view.t1 && view.t1.titles.indexOf('jobStatusDesc') !== -1) ok('标签 tooltip 说明来自 BOSS 的 jobStatusDesc');
      else bad('标签 tooltip 缺来源', view.t1 && view.t1.titles);
    }

    console.log('\n== 2. 切到全部：已下架行显示下架日期与在招区间 ==');
    {
      const view = await dash.eval(`(() => {
        const sel = document.getElementById('filterOffline');
        sel.value = 'all';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        const cell = (id) => {
          const el = document.querySelector('tr[data-row="' + id + '"] td.time-cell');
          return el ? {
            text: el.textContent.replace(/\\s+/g, ' ').trim(),
            titles: Array.from(el.querySelectorAll('[title]')).map((n) => n.getAttribute('title')).join(' | ')
          } : null;
        };
        return { rows: document.querySelectorAll('#tableWrap tbody tr[data-row]').length, t3: cell('t3'), t4: cell('t4') };
      })()`);
      if (view.rows === 4) ok('全部：4 行');
      else bad('全部行数不对', String(view.rows));
      if (view.t3 && view.t3.text.indexOf('下架 ') !== -1 && view.t3.text.indexOf('在招至 ') !== -1) {
        ok('t3：下架日期 + 在招至（区间）→ ' + view.t3.text);
      } else {
        bad('t3 下架时间列不对', JSON.stringify(view.t3));
      }
      if (view.t3 && view.t3.titles.indexOf('真实下架时间在这两者之间') !== -1) ok('区间 tooltip 说明真实下架介于两者之间');
      else bad('区间 tooltip 不对', view.t3 && view.t3.titles);
      if (view.t4 && view.t4.text.indexOf('下架 ') !== -1 && view.t4.text.indexOf('在招至') === -1) {
        ok('t4：没有在招记录的只显示下架日期，不编区间');
      } else {
        bad('t4 下架时间列不对', JSON.stringify(view.t4));
      }
      if (view.t4 && view.t4.titles.indexOf('真实下架时间可能更早') !== -1) ok('无在招记录时 tooltip 说明真实下架可能更早');
      else bad('t4 tooltip 不对', view.t4 && view.t4.titles);
    }

    console.log('\n== 3. 按时间排序：首击降序（最新在前），再击升序 ==');
    {
      const order = () => dash.eval(`Array.from(document.querySelectorAll('#tableWrap tbody tr[data-row]')).map((row) => row.dataset.row)`);
      await dash.eval(`document.querySelector('#tableWrap th[data-key="time"]').click()`);
      await sleep(350);
      const desc = await order();
      if (desc[0] === 't4') ok('按时间降序：最新的 t4 排第一（' + desc.join(',') + '）');
      else bad('降序不对', JSON.stringify(desc));
      const note = await dash.eval(`document.getElementById('previewNote').textContent`);
      if (note.indexOf('按时间降序') !== -1) ok('口径注明「按时间降序」');
      else bad('排序口径没显示', note);
      await dash.eval(`document.querySelector('#tableWrap th[data-key="time"]').click()`);
      await sleep(350);
      const asc = await order();
      if (asc[0] === 't2') ok('按时间升序：最早的 t2 排第一（' + asc.join(',') + '）');
      else bad('升序不对', JSON.stringify(asc));
    }

    console.log('\n== 4. CSV 导出：新字段带齐、标签翻成可读文案 ==');
    {
      const csv = await dash.eval(`toCsv(sortedJobs().filter((j) => j.id === 't3'))`);
      const lines = csv.split('\r\n');
      const head = lines[0];
      const row = lines[1] || '';
      for (const col of ['首次发现时间', 'BOSS发布标签', '发布标签采集时间', '上次确认在招时间', '下架发现时间', '下架依据']) {
        if (head.indexOf('"' + col + '"') !== -1) ok('CSV 表头含：' + col);
        else bad('CSV 缺表头：' + col);
      }
      if (row.indexOf('"closed-text"') !== -1) ok('CSV 行带下架依据');
      else bad('CSV 行缺下架依据', row);
      const csv2 = await dash.eval(`toCsv([{ id: 'x', publishHint: 'recruiting' }])`);
      if (csv2.indexOf('"超过一周（BOSS标注：招聘中）"') !== -1) ok('CSV 把 recruiting 翻成可读文案');
      else bad('CSV 标签没翻译', csv2);
      const json = await dash.eval(`JSON.parse(JSON.stringify(sortedJobs().filter((j) => j.id === 't1')))`);
      if (json[0] && json[0].publishHint === 'new' && json[0].crawlTime) ok('JSON 导出原样带 publishHint / crawlTime');
      else bad('JSON 字段缺失', JSON.stringify(json[0]));
    }

    console.log('\n== 5. saveJobs 合并：首次发现不被覆盖，发布标签成对更新时间 ==');
    {
      const before = await dash.eval(`chrome.storage.local.get('jobs').then((d) => (d.jobs || []).find((j) => j.id === 't1'))`);
      await dash.eval(`chrome.runtime.sendMessage({
        action: 'saveJobs',
        jobs: [
          { id: 't1', title: '岗位 t1', crawlTime: '2030-01-01T00:00:00.000Z', publishHint: '招聘中', source: 'api' },
          { id: 't5', title: '新岗位', publishHint: '最新', source: 'api' }
        ]
      }).then((r) => r)`);
      await sleep(400);
      const after = await dash.eval(`chrome.storage.local.get('jobs').then((d) => {
        const list = d.jobs || [];
        return { t1: list.find((j) => j.id === 't1') || null, t5: list.find((j) => j.id === 't5') || null };
      })`);
      if (after.t1 && after.t1.crawlTime === before.crawlTime) ok('t1 首次发现时间保持原值，不被后来的采集覆盖');
      else bad('crawlTime 被覆盖了', JSON.stringify({ before: before.crawlTime, after: after.t1 && after.t1.crawlTime }));
      if (after.t1 && after.t1.publishHint === 'recruiting' && after.t1.publishHintAt && after.t1.publishHintAt !== before.publishHintAt) {
        ok('t1 发布标签更新为 recruiting，并刷新 publishHintAt');
      } else {
        bad('t1 标签没更新', JSON.stringify(after.t1 && { hint: after.t1.publishHint, at: after.t1.publishHintAt }));
      }
      if (after.t5 && after.t5.publishHint === 'new' && after.t5.publishHintAt && after.t5.crawlTime) {
        ok('新记录 t5：中文标签「最新」归一成 new，首次发现时间由入库时自动补');
      } else {
        bad('新记录 t5 不对', JSON.stringify(after.t5));
      }
    }

    console.log('\n' + (fails === 0 ? '全部通过' : `失败 ${fails} 项`));
    cleanup();
    process.exit(fails === 0 ? 0 : 1);
  } catch (error) {
    bad('异常', error && error.stack ? error.stack : String(error));
    cleanup();
    process.exit(1);
  }
})();
