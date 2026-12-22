#!/usr/bin/env node
/**
 * dev/e2e-validate.js — 「校验下架」端到端验证
 *
 * 覆盖：
 *   1. 三态判定：在招 / 明确下架（404、关闭文案、跳转到别的岗位）/ 未知（403）不误标；
 *   2. 下架页仍保留 JD 容器时也必须判 closed（关闭文案优先），补全同样不把关闭页当正文；
 *   3. 任务选择：今天已确认在招的、已标下架的都不发请求（次日会重置回待查）；
 *   4. 结果落库：aliveAt / closedAt + closedReason，未知不写任何字段；
 *   5. 数据页：默认隐藏已下架、可切「只看已下架」、行上有标记、清理已下架二次确认后只删这些；
 *   6. 进度写 validateTask（与补全的 progress 分开），日志进侧边栏 logs。
 *
 * 跑法：node dev/e2e-validate.js [扩展目录]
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

// ---------------- 伪造 BOSS 页面 ----------------

const ALIVE_ID = 'valAlive001';
const DEAD404_ID = 'valDead404';
const DEADTEXT_ID = 'valDeadText';
const REDIRECT_ID = 'valRedirect';
const UNKNOWN_ID = 'valUnknown';
const FRESH_ID = 'valFreshAlive';
const MARKED_ID = 'valMarkedClosed';
const BACKFILL_ID = 'valBackfillClosed';

const head = (title, extraHead) => `<html><head><meta charset="utf-8"><title>${title}</title>${extraHead || ''}</head><body>`;
const JD_TEXT = '负责核心交易系统的设计与开发，参与需求评审与架构演进。要求熟悉 Java、Spring Boot、MySQL 与消息中间件，有高并发经验者优先。';

const alivePage = () => head('Java 后端开发工程师 - BOSS直聘', '<script>window.__INITIAL_STATE__ = {"jobInfo":{"jobStatusDesc":"最新"}};</script>') + `
  <div class="job-banner"><h1 class="name">Java 后端开发工程师</h1><span class="salary">30-45K</span></div>
  <div class="job-sec"><h3>职位描述</h3><div class="job-sec-text">${JD_TEXT}</div></div>
</body></html>`;

// 下架页仍保留 JD 容器：判定必须关闭文案优先
const deadTextPage = () => head('Java 后端开发工程师 - BOSS直聘') + `
  <div class="job-banner"><h1 class="name">Java 后端开发工程师</h1><span class="job-status">该职位已下线</span></div>
  <div class="job-sec"><h3>职位描述</h3><div class="job-sec-text">${JD_TEXT}</div></div>
</body></html>`;

// 302 到别的岗位页：canonical 指向另一个 jobId，内容仍是完整详情页
const redirectPage = () => head('推荐岗位 - BOSS直聘',
  '<link rel="canonical" href="https://www.zhipin.com/job_detail/otherJob999.html">') + `
  <div class="job-banner"><h1 class="name">别的岗位</h1></div>
  <div class="job-sec"><h3>职位描述</h3><div class="job-sec-text">${JD_TEXT}</div></div>
</body></html>`;

const listPage = () => head('BOSS直聘') + '<div class="job-list">列表</div><p>' + '列表页占位文本'.repeat(8) + '</p></body></html>';

(() => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-validate-' + Date.now());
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
    const hits = {};
    const bump = (id) => { hits[id] = (hits[id] || 0) + 1; };

    const zhipin = await Cdp.openPage('about:blank');
    zhipin.on('Fetch.requestPaused', async (p) => {
      const url = p.request.url;
      let pn = url;
      try { pn = new URL(url).pathname; } catch (e) { /* ignore */ }
      const fulfill = (body, code) => zhipin.send('Fetch.fulfillRequest', {
        requestId: p.requestId,
        responseCode: code || 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(body).toString('base64')
      }).catch(() => {});
      try {
        if (pn === `/job_detail/${ALIVE_ID}.html`) { bump(ALIVE_ID); return await fulfill(alivePage()); }
        if (pn === `/job_detail/${DEAD404_ID}.html`) { bump(DEAD404_ID); return await fulfill(head('404') + '<p>页面不存在</p></body></html>', 404); }
        if (pn === `/job_detail/${DEADTEXT_ID}.html`) { bump(DEADTEXT_ID); return await fulfill(deadTextPage()); }
        if (pn === `/job_detail/${REDIRECT_ID}.html`) { bump(REDIRECT_ID); return await fulfill(redirectPage()); }
        if (pn === `/job_detail/${UNKNOWN_ID}.html`) { bump(UNKNOWN_ID); return await fulfill(head('403') + '<p>Forbidden</p></body></html>', 403); }
        if (pn === `/job_detail/${FRESH_ID}.html`) { bump(FRESH_ID); return await fulfill(alivePage()); }
        if (pn === `/job_detail/${MARKED_ID}.html`) { bump(MARKED_ID); return await fulfill(alivePage()); }
        if (pn === `/job_detail/${BACKFILL_ID}.html`) { bump(BACKFILL_ID); return await fulfill(deadTextPage()); }
        if (pn.indexOf('/job_detail/') === 0) { bump('other'); return await fulfill(alivePage()); }
        return await fulfill(listPage());
      } catch (e) { /* ignore */ }
    });
    await zhipin.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    await zhipin.send('Page.navigate', { url: 'https://www.zhipin.com/web/geek/job' });
    await sleep(2200);

    const driver = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1000);

    const now = Date.now();
    const todayStart = new Date(now).setHours(0, 0, 0, 0);
    const seed = [
      { id: ALIVE_ID, title: '在招岗位', description: '旧 JD', url: `https://www.zhipin.com/job_detail/${ALIVE_ID}.html`, detailSource: 'detail-page', crawlTime: new Date(now - 20 * 86400000).toISOString() },
      { id: DEAD404_ID, title: '404 岗位', description: '旧 JD', url: `https://www.zhipin.com/job_detail/${DEAD404_ID}.html`, detailSource: 'detail-page', crawlTime: new Date(now - 19 * 86400000).toISOString() },
      { id: DEADTEXT_ID, title: '文案关闭岗位', description: '旧 JD', url: `https://www.zhipin.com/job_detail/${DEADTEXT_ID}.html`, detailSource: 'detail-page', crawlTime: new Date(now - 18 * 86400000).toISOString() },
      { id: REDIRECT_ID, title: '跳转岗位', description: '旧 JD', url: `https://www.zhipin.com/job_detail/${REDIRECT_ID}.html`, detailSource: 'detail-page', crawlTime: new Date(now - 17 * 86400000).toISOString() },
      { id: UNKNOWN_ID, title: '风控岗位', description: '旧 JD', url: `https://www.zhipin.com/job_detail/${UNKNOWN_ID}.html`, detailSource: 'detail-page', crawlTime: new Date(now - 16 * 86400000).toISOString() },
      { id: FRESH_ID, title: '刚确认在招', description: '旧 JD', url: `https://www.zhipin.com/job_detail/${FRESH_ID}.html`, detailSource: 'detail-page', aliveAt: todayStart, crawlTime: new Date(now - 15 * 86400000).toISOString() },
      { id: MARKED_ID, title: '已标下架', description: '旧 JD', url: `https://www.zhipin.com/job_detail/${MARKED_ID}.html`, detailSource: 'detail-page', closedAt: now - 86400000, closedReason: 'http-404', crawlTime: new Date(now - 14 * 86400000).toISOString() }
    ];
    await driver.eval(`chrome.storage.local.set({ jobs: ${JSON.stringify(seed)} }).then(() => true)`);
    await sleep(300);

    // ---- 0. 先把合法请求都发给 zhipin 标签页，拿到 tabId ----
    const tabId = await driver.eval(`(async () => {
      const tabs = await chrome.tabs.query({ url: 'https://www.zhipin.com/*' });
      return tabs.length ? tabs[0].id : null;
    })()`);
    if (tabId == null) { bad('没找到 BOSS 标签页'); cleanup(); process.exit(1); }
    ok('找到 BOSS 标签页 id=' + tabId);

    console.log('\n== 1. 补全也不把「有 JD 容器 + 关闭文案」的页当正文 ==');
    {
      const reply = await driver.eval(`new Promise((resolve) => {
        chrome.tabs.sendMessage(${tabId}, { action: 'backfill', tasks: [{ id: ${JSON.stringify(BACKFILL_ID)}, title: '关闭页补全' }] }, (r) => resolve(r || null));
      })`);
      if (reply && reply.started) ok('backfill 已启动');
      else bad('backfill 没启动', JSON.stringify(reply));
      // 等补全跑完（单条，无冷却）
      let progress = null;
      for (let i = 0; i < 40; i++) {
        await sleep(400);
        progress = await driver.eval(`chrome.storage.local.get('progress').then((d) => d.progress || null)`);
        if (progress && progress.status === 'done') break;
      }
      if (progress && progress.status === 'done') ok('backfill 完成：' + JSON.stringify({ done: progress.done, failed: progress.failed, reasons: progress.reasons }));
      else bad('backfill 没结束', JSON.stringify(progress));
      await sleep(400);
      const jobs = await driver.eval(`chrome.storage.local.get('jobs').then((d) => d.jobs || [])`);
      const hit = jobs.find((j) => j.id === BACKFILL_ID);
      if (hit && !hit.description && hit.detailError === 'closed') ok('关闭页被标 closed、没写入 JD');
      else bad('关闭页被误当正文', JSON.stringify(hit));
      // 清掉这条，别影响后面的校验
      await driver.eval(`chrome.storage.local.get('jobs').then((d) => {
        const jobs = (d.jobs || []).filter((j) => j.id !== ${JSON.stringify(BACKFILL_ID)});
        return chrome.storage.local.set({ jobs });
      })`);
      await driver.eval(`chrome.storage.local.set({ progress: { status: 'idle', total: 0, done: 0, failed: 0, updatedAt: Date.now() } })`);
    }

    console.log('\n== 2. 开始校验：只下发需要查的 5 条 ==');
    for (const id of Object.keys(hits)) delete hits[id];
    const started = await driver.eval(`chrome.runtime.sendMessage({ action: 'startValidate' })`);
    if (started && started.success && started.started) ok('startValidate 启动成功');
    else bad('启动失败', JSON.stringify(started));
    if (started && started.total === 5) ok('本批 5 条（跳过今天已确认在招 + 已标下架）');
    else bad('本批条数不对', String(started && started.total));
    if (started && started.remaining === 5) ok('remaining = 5');
    else bad('remaining 不对', String(started && started.remaining));

    let task = null;
    for (let i = 0; i < 80; i++) {
      await sleep(500);
      task = await driver.eval(`chrome.storage.local.get('validateTask').then((d) => d.validateTask || null)`);
      if (task && (task.status === 'done' || task.status === 'aborted')) break;
    }
    if (task && task.status === 'done') ok('校验完成：' + JSON.stringify({ total: task.total, done: task.done, alive: task.alive, closed: task.closed, unknown: task.unknown }));
    else bad('校验没正常结束', JSON.stringify(task));
    if (task && task.status === 'done' && task.alive === 1 && task.closed === 3 && task.unknown === 1) ok('计数：在招 1 · 下架 3 · 未确认 1');
    else bad('计数不对', JSON.stringify(task && { alive: task.alive, closed: task.closed, unknown: task.unknown }));
    if (hits[FRESH_ID] === undefined && hits[MARKED_ID] === undefined) ok('跳过项一次请求都没发');
    else bad('跳过项被请求了', JSON.stringify({ fresh: hits[FRESH_ID], marked: hits[MARKED_ID] }));

    console.log('\n== 3. 三态落库 ==');
    const jobs = await driver.eval(`chrome.storage.local.get('jobs').then((d) => d.jobs || [])`);
    const byId = Object.fromEntries(jobs.map((j) => [j.id, j]));
    {
      const j = byId[ALIVE_ID];
      if (j && typeof j.aliveAt === 'number' && !j.closedAt) ok('在招：写 aliveAt，无 closedAt');
      else bad('在招标记不对', JSON.stringify(j));
      if (j && j.description === '旧 JD') ok('校验不覆盖原 JD');
      else bad('JD 被改了', j && j.description);
      if (j && j.publishHint === 'new' && typeof j.publishHintAt === 'string' && j.publishHintAt) ok('顺手读出 BOSS 发布标签：最新 → 一周内');
      else bad('发布标签没记上', JSON.stringify(j && { hint: j.publishHint, at: j.publishHintAt }));
    }
    {
      const j = byId[DEAD404_ID];
      if (j && j.closedAt && j.closedReason === 'http-404') ok('404：closedAt + http-404');
      else bad('404 标记不对', JSON.stringify(j));
    }
    {
      const j = byId[DEADTEXT_ID];
      if (j && j.closedAt && j.closedReason === 'closed-text') ok('文案关闭：closedAt + closed-text（关闭文案优先）');
      else bad('文案关闭标记不对', JSON.stringify(j));
    }
    {
      const j = byId[REDIRECT_ID];
      if (j && j.closedAt && j.closedReason === 'redirect') ok('跳转别的岗位：closedAt + redirect');
      else bad('跳转标记不对', JSON.stringify(j));
    }
    {
      const j = byId[UNKNOWN_ID];
      if (j && !j.closedAt && !j.aliveAt) ok('403：不写任何校验字段（不误删）');
      else bad('未知被误标', JSON.stringify(j));
    }
    {
      const j = byId[FRESH_ID];
      if (j && j.aliveAt === todayStart && !j.closedAt) ok('当天已确认在招：原 aliveAt 未动');
      else bad('跳过项被改了', JSON.stringify(j));
    }
    {
      const j = byId[MARKED_ID];
      if (j && j.closedAt === now - 86400000) ok('已标下架：原 closedAt 未动');
      else bad('已标下架被改了', JSON.stringify(j));
    }

    console.log('\n== 4. 日志进了侧边栏控制台 ==');
    const logs = await driver.eval(`chrome.storage.local.get('logs').then((d) => d.logs || [])`);
    const lines = logs.map((l) => l.m || '');
    if (lines.some((l) => l.indexOf('开始校验下架') !== -1)) ok('有开始日志');
    else bad('缺开始日志');
    if (lines.some((l) => l.indexOf('校验完成：在招 1 条，下架 3 条，未确认 1 条') !== -1)) ok('有完成汇总日志');
    else bad('缺完成日志', lines.slice(-3).join(' | '));

    console.log('\n== 5. 数据页：默认隐藏已下架 + 筛选切换 + 标记 ==');
    await sleep(400);
    const view = await driver.eval(`(() => ({
      rows: document.querySelectorAll('#tableWrap tbody tr[data-row]').length,
      note: document.getElementById('previewNote').textContent,
      purge: document.getElementById('btnPurgeOffline').textContent,
      purgeDisabled: document.getElementById('btnPurgeOffline').disabled,
      validate: document.getElementById('btnValidate').textContent,
      statOffline: document.getElementById('statOffline').textContent,
      statOfflineHas: document.getElementById('statOffline').classList.contains('has'),
      badges: Array.from(document.querySelectorAll('#tableWrap tbody tr .tag')).map((el) => el.textContent).filter((t) => t === '已下架').length
    }))()`);
    if (view.rows === 3) ok('默认只展示 3 条（在招 / 未确认 / 刚确认在招）');
    else bad('默认行数不对', JSON.stringify(view));
    if (view.note.indexOf('已隐藏 4 条已下架') !== -1) ok('提示已隐藏 4 条已下架');
    else bad('隐藏提示不对', view.note);
    if (view.purge === '清理已下架（4）' && view.purgeDisabled === false) ok('清理已下架按钮带条数：' + view.purge);
    else bad('清理按钮不对', JSON.stringify({ purge: view.purge, disabled: view.purgeDisabled }));
    if (view.validate === '校验下架（待查 1）') ok('校验按钮显示待查 1 条（只有 403 那条还没结论）');
    else bad('校验按钮文案不对', view.validate);
    if (view.statOffline === '已下架 4' && view.statOfflineHas) ok('岗位总数旁显示已下架数：' + view.statOffline);
    else bad('已下架计数不对', JSON.stringify({ text: view.statOffline, has: view.statOfflineHas }));

    const timeView = await driver.eval(`(() => {
      const cell = (id) => {
        const el = document.querySelector('tr[data-row="' + id + '"] td.time-cell');
        return el ? {
          text: el.textContent.replace(/\\s+/g, ' ').trim(),
          titles: Array.from(el.querySelectorAll('[title]')).map((n) => n.getAttribute('title')).join(' | ')
        } : null;
      };
      return {
        head: Array.from(document.querySelectorAll('#tableWrap thead th')).map((th) => th.textContent.trim()),
        alive: cell(${JSON.stringify(ALIVE_ID)}),
        unknown: cell(${JSON.stringify(UNKNOWN_ID)})
      };
    })()`);
    if (timeView.head.indexOf('时间') !== -1) ok('表头有时间列');
    else bad('表头缺时间列', JSON.stringify(timeView.head));
    if (timeView.alive && timeView.alive.text.indexOf('发现 ') !== -1 && timeView.alive.text.indexOf('一周内') !== -1) {
      ok('在招行时间列：发现日期 + 一周内标签 → ' + timeView.alive.text);
    } else {
      bad('在招行时间列不对', JSON.stringify(timeView.alive));
    }
    if (timeView.alive && timeView.alive.titles.indexOf('首次发现') !== -1) ok('时间格 tooltip 说明了首次发现的口径');
    else bad('tooltip 缺口径', timeView.alive && timeView.alive.titles);
    if (timeView.unknown && timeView.unknown.text.indexOf('发现 ') !== -1 && timeView.unknown.text.indexOf('一周内') === -1) {
      ok('未读标签的行只有发现日期，不瞎编标签');
    } else {
      bad('未读标签行不对', JSON.stringify(timeView.unknown));
    }

    const only = await driver.eval(`(() => {
      const sel = document.getElementById('filterOffline');
      sel.value = 'only';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        rows: document.querySelectorAll('#tableWrap tbody tr[data-row]').length,
        offlineRows: document.querySelectorAll('#tableWrap tbody tr.offline').length,
        badges: Array.from(document.querySelectorAll('#tableWrap tbody tr .tag')).filter((el) => el.textContent === '已下架').length,
        note: document.getElementById('previewNote').textContent
      };
    })()`);
    if (only.rows === 4 && only.offlineRows === 4 && only.badges === 4) ok('只看已下架：4 行全带「已下架」标记并灰显');
    else bad('只看已下架不对', JSON.stringify(only));
    if (only.note.indexOf('只看已下架') !== -1) ok('筛选说明包含「只看已下架」');
    else bad('筛选说明不对', only.note);

    const deadTime = await driver.eval(`(() => {
      const el = document.querySelector('tr[data-row="${DEADTEXT_ID}"] td.time-cell');
      return el ? {
        text: el.textContent.replace(/\\s+/g, ' ').trim(),
        titles: Array.from(el.querySelectorAll('[title]')).map((n) => n.getAttribute('title')).join(' | ')
      } : null;
    })()`);
    if (deadTime && deadTime.text.indexOf('下架 ') !== -1) ok('已下架行时间列带「下架 日期」：' + deadTime.text);
    else bad('已下架行时间列不对', JSON.stringify(deadTime));
    if (deadTime && deadTime.titles.indexOf('真实下架时间') !== -1) ok('下架 tooltip 说明了真实下架时间是不确定的区间');
    else bad('下架 tooltip 缺口径', deadTime && deadTime.titles);

    const csv = await driver.eval(`toCsv([{
      id: 't1', title: '示例', crawlTime: '2026-12-18T02:00:00.000Z',
      publishHint: 'new', publishHintAt: '2026-12-20T02:00:00.000Z',
      aliveAt: 1766200000000, closedAt: 1766300000000, closedReason: 'http-404'
    }])`);
    const csvHead = csv.split('\\r\\n')[0];
    for (const col of ['首次发现时间', 'BOSS发布标签', '发布标签采集时间', '上次确认在招时间', '下架发现时间', '下架依据']) {
      if (csvHead.indexOf('"' + col + '"') !== -1) ok('CSV 含字段：' + col);
      else bad('CSV 缺字段：' + col);
    }
    if (csv.indexOf('"一周内发布（BOSS标注：最新）"') !== -1) ok('CSV 把发布标签翻成了可读文案');
    else bad('CSV 发布标签没翻译', csv.split('\\r\\n')[1]);

    const allView = await driver.eval(`(() => {
      const sel = document.getElementById('filterOffline');
      sel.value = 'all';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return { rows: document.querySelectorAll('#tableWrap tbody tr[data-row]').length };
    })()`);
    if (allView.rows === 7) ok('全部（含已下架）：7 行');
    else bad('全部行数不对', String(allView.rows));

    console.log('\n== 6. 清理已下架：二次确认后只删 closedAt 记录 ==');
    const purged = await driver.eval(`(async () => {
      const sel = document.getElementById('filterOffline');
      sel.value = '';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const btn = document.getElementById('btnPurgeOffline');
      btn.click();
      const first = btn.textContent;
      btn.click();
      await new Promise((r) => setTimeout(r, 900));
      const data = await chrome.storage.local.get('jobs');
      return { first, ids: (data.jobs || []).map((j) => j.id) };
    })()`);
    if (purged.first.indexOf('确认删除 4 条') !== -1) ok('第一次点是确认提示：' + purged.first);
    else bad('没有二次确认', purged.first);
    const left = purged.ids.slice().sort().join(',');
    const want = [ALIVE_ID, UNKNOWN_ID, FRESH_ID].sort().join(',');
    if (left === want) ok('只删掉 4 条已下架，保留在招/未知/跳过项');
    else bad('清理结果不对', left);

    console.log('\n' + (fails === 0 ? '全部通过' : `失败 ${fails} 项`));
    cleanup();
    process.exit(fails === 0 ? 0 : 1);
  })().catch((error) => {
    bad('异常', error && error.stack ? error.stack : String(error));
    cleanup();
    process.exit(1);
  });
})();
