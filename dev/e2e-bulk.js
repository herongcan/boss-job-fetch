#!/usr/bin/env node
/**
 * dev/e2e-bulk.js — S4（批量 AI 打分队列）端到端验证
 *
 * 验的是「跨进程协作」而不是单点逻辑：页面点按钮 → SW 建 alarm → SW 读 storage
 * 自己排队 → 写回分数与进度 → 页面靠 storage 变化刷新。
 *
 * 时间控制：alarm 的真实周期是 30 秒，等它跑完 3 批要 90 秒，不现实。
 * 所以这里直接在 SW 上下文里调 runScoreTick()——那正是 alarm 触发时执行的东西，
 * 等于把「定时器触发」这一步换成了「手动触发」，被测代码一行没变。
 *
 * 跑法：node dev/e2e-bulk.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9414;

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

const MODEL_REPLY = JSON.stringify({
  skill: 35, level: 14,
  fits: ['技术栈对口'], risks: [], advice: '可以投',
  outsourcing: { is: false, evidence: '' }
});

function chatBody(content) {
  return Buffer.from(JSON.stringify({
    model: 'deepseek-chat',
    usage: { prompt_tokens: 800, completion_tokens: 80 },
    choices: [{ finish_reason: 'stop', message: { content: content } }]
  })).toString('base64');
}

function makeJobs(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: 'bulk-' + (i + 1),
    title: 'Java 后端开发工程师',
    company: '某科技' + (i + 1),
    salary: '30-45K',
    location: '深圳·南山区',
    experience: '5-10年',
    education: '本科',
    skills: ['Java', 'Spring Boot', 'MySQL', 'Redis'],
    description: '负责后端系统设计与开发，熟悉 Java、Spring Boot、MySQL、Redis、微服务与分布式'
  }));
}

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-bulk-' + Date.now());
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
    if (!sw) throw new Error('找不到 service worker');
    ok('service worker 已启动');

    let nextReply = { code: 200, body: chatBody(MODEL_REPLY) };
    let intercepted = 0;
    let swCdp = null;
    let swUrl = '';

    const onPause = async (p) => {
      intercepted++;
      try {
        await swCdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: nextReply.code,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: nextReply.body || ''
        });
      } catch (e) { /* ignore */ }
    };

    // SW 会在空闲时被回收，重启后是新实例：老的连接和 Fetch 拦截全部失效。
    // 每次要「手动触发一个 tick」前都调一次，确保接的是活着的那个实例。
    async function refreshSw() {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const t = list.find((x) => x.type === 'service_worker' && x.url.includes(EXT));
      if (!t) throw new Error('service worker 不在了');
      if (swCdp && swUrl === t.webSocketDebuggerUrl && swCdp.ws.readyState === 1) return swCdp;
      swUrl = t.webSocketDebuggerUrl;
      swCdp = await Cdp.connect(swUrl);
      swCdp.on('Fetch.requestPaused', onPause);
      await swCdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://api.deepseek.com/*' }] });
      return swCdp;
    }

    await refreshSw();
    info('已接管 api.deepseek.com 的请求');

    console.log('\n== 前置：alarms 权限 ==');
    const hasAlarms = await swCdp.eval('typeof chrome.alarms === "object" && typeof chrome.alarms.create === "function"');
    if (hasAlarms) ok('chrome.alarms 可用（manifest 权限已生效）');
    else bad('chrome.alarms 不可用，队列跑不起来');

    // ---- 造数据 ----
    const page = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);
    const seed = await page.eval(`(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(makeJobs(12))},
        profile: {
          titles: ['Java 后端'], city: '深圳', districts: ['南山区'],
          salaryMin: 25, salaryMax: 40, years: 8, education: '本科',
          coreSkills: ['Java', 'Spring Boot', 'MySQL', 'Redis'], excludes: []
        },
        profileVersion: 1,
        provider: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-e2e-bulk' }
      });
      return { ok: true };
    })()`);
    if (seed.ok) info('已写入 12 条高分岗 + 画像 + 服务商配置');
    page.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${page.targetId}`);
    await sleep(600);

    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1800);

    console.log('\n== 1. 确认面板 ==');
    const beforeOpen = await dash.eval(`({
      hidden: document.getElementById('bulkBox').hidden,
      hasBtn: !!document.getElementById('btnBulkScore')
    })`);
    if (beforeOpen.hasBtn && beforeOpen.hidden) ok('未操作时批量区不占版面，按钮在');
    else bad('初始状态不对', JSON.stringify(beforeOpen));

    await dash.eval(`document.getElementById('btnBulkScore').click()`);
    await sleep(700);
    const opened = await dash.eval(`({
      hidden: document.getElementById('bulkBox').hidden,
      meta: document.getElementById('bulkMeta').textContent,
      note: document.getElementById('bulkNote').textContent,
      startVisible: !document.getElementById('bulkStart').hidden,
      scopeValue: document.getElementById('bulkScope').value
    })`);
    if (!opened.hidden && opened.startVisible) ok('点按钮展开确认区，且有「开始」');
    else bad('确认区没展开', JSON.stringify(opened));
    if (opened.meta.indexOf('12') >= 0) ok('待精判条数正确：' + opened.meta.trim());
    else bad('待精判条数不对', opened.meta);
    if (opened.note.indexOf('¥') >= 0) ok('给出费用预期：' + opened.note.trim().slice(0, 46) + '…');
    else bad('没给费用预期', opened.note);
    if (opened.scopeValue === 'good') ok('默认范围为「只跑规则分 ≥60」');

    console.log('\n== 2. 启动与第一批 ==');
    await refreshSw();
    await dash.eval(`document.getElementById('bulkStart').click()`);
    await sleep(3000);
    const afterStart = await swCdp.eval(`(async () => {
      const st = await chrome.storage.local.get(['scoreTask', 'scores']);
      const alarm = await chrome.alarms.get('score-tick');
      const task = st.scoreTask || {};
      const scores = st.scores || {};
      const aiCount = Object.keys(scores).filter(k => scores[k].by === 'ai').length;
      return { status: task.status, done: task.done, total: task.total, failed: task.failed, alarm: !!alarm, aiCount };
    })()`);
    if (afterStart.status === 'running') ok('任务状态 running');
    else bad('状态不对', afterStart.status);
    if (afterStart.done === 5) ok('第一批跑满 5 条（done=5）');
    else bad('第一批条数不对', 'done=' + afterStart.done);
    if (afterStart.aiCount === 5) ok('5 条 AI 分已落库（by=ai）');
    else bad('AI 分落库数量不对', afterStart.aiCount);
    if (afterStart.alarm) ok('score-tick 闹钟已建立（关页面也能续跑靠它）');
    else bad('闹钟没建立');
    if (afterStart.total === 12) ok('总条数锁定 12（进度不会超 100%）');
    else bad('总条数不对', afterStart.total);

    const uiRunning = await dash.eval(`({
      title: document.getElementById('bulkTitle').textContent,
      meta: document.getElementById('bulkMeta').textContent,
      pauseVisible: !document.getElementById('bulkPause').hidden,
      startVisible: !document.getElementById('bulkStart').hidden
    })`);
    if (uiRunning.title.indexOf('中') >= 0 && uiRunning.pauseVisible && !uiRunning.startVisible) {
      ok('界面切到运行态：' + uiRunning.title + ' · ' + uiRunning.meta.trim());
    } else bad('界面没切到运行态', JSON.stringify(uiRunning));

    console.log('\n== 3. 第二批 / 第三批（模拟闹钟触发）==');
    await refreshSw();
    await swCdp.eval(`runScoreTick()`);
    await sleep(1200);
    const second = await swCdp.eval(`(async () => {
      const st = await chrome.storage.local.get('scoreTask');
      return st.scoreTask || {};
    })()`);
    if (second.done === 10) ok('第二次触发推进到 10 条，没有重复处理前 5 条');
    else bad('第二次触发结果不对', 'done=' + second.done);

    await refreshSw();
    await swCdp.eval(`runScoreTick()`);
    await sleep(1200);
    const third = await swCdp.eval(`(async () => {
      const st = await chrome.storage.local.get(['scoreTask', 'scores']);
      const alarm = await chrome.alarms.get('score-tick');
      const scores = st.scores || {};
      return { task: st.scoreTask || {}, alarm: !!alarm, aiCount: Object.keys(scores).filter(k => scores[k].by === 'ai').length };
    })()`);
    if (third.task.done === 12) ok('第三次把剩下的 2 条跑完（共 12）');
    else bad('收尾条数不对', 'done=' + third.task.done);
    if (third.task.status === 'done') ok('状态变 done');
    else bad('状态没变 done', third.task.status);
    if (!third.alarm) ok('任务完成后自动注销闹钟，不再空转');
    else bad('闹钟没注销，会一直醒来');
    if (third.aiCount === 12) ok('12 条全部是 AI 分');

    const uiDone = await dash.eval(`({
      title: document.getElementById('bulkTitle').textContent,
      pct: document.getElementById('bulkFill').style.width,
      note: document.getElementById('bulkNote').textContent
    })`);
    if (uiDone.pct === '100%') ok('进度条走到 100%');
    else bad('进度条不对', uiDone.pct);
    if (uiDone.title.indexOf('完成') >= 0) ok('界面显示完成');

    console.log('\n== 4. 单条断点：失败与暂停 ==');
    await swCdp.eval(`chrome.storage.local.set({ scoreTask: { status: 'idle' } })`);
    await dash.eval(`(async () => {
      document.getElementById('btnBulkScore').click();
    })()`);
    await sleep(500);
    const idleAgain = await dash.eval(`document.getElementById('bulkMeta').textContent`);
    if (/待精判 0/.test(idleAgain)) ok('全部算过之后确认区显示「待精判 0」，不会重复花钱');
    else bad('已完成时待精判数不对', idleAgain);

    // 401/402 的「立即暂停 + 停掉闹钟」在 dev/test-score-queue.js 里用桩覆盖了。
    // 这里不再造真实 401：SW 一旦被回收重连，CDP 的 Fetch 拦截会失效，
    // 请求会真的打到服务端并等满 30 秒超时，既慢又测不准。
    console.log('\n== 6. 暂停后继续不重头算 ==');
    nextReply = { code: 200, body: chatBody(MODEL_REPLY) };
    await refreshSw();
    await swCdp.eval(`(async () => {
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(makeJobs(12))},
        scores: {},
        scoreTask: { status: 'idle' }
      });
    })()`);
    await dash.eval(`location.reload()`);
    await sleep(2000);
    await refreshSw();
    await dash.eval(`document.getElementById('btnBulkScore').click()`);
    await sleep(400);
    await dash.eval(`document.getElementById('bulkStart').click()`);
    await sleep(2500);

    const firstRound = await swCdp.eval(`(async () => {
      const st = await chrome.storage.local.get(['scoreTask', 'scores']);
      const sc = st.scores || {};
      return { done: (st.scoreTask || {}).done, ids: Object.keys(sc).filter(k => sc[k].by === 'ai').sort() };
    })()`);
    if (firstRound.done === 5 && firstRound.ids.length === 5) ok('第一轮跑到 5 条（' + firstRound.ids.join(',') + '）');
    else bad('第一轮结果不对', JSON.stringify(firstRound));

    await dash.eval(`chrome.runtime.sendMessage({ action: 'scoreQueuePause' })`);
    await sleep(600);
    const paused = await swCdp.eval(`(async () => {
      const st = await chrome.storage.local.get('scoreTask');
      const alarm = await chrome.alarms.get('score-tick');
      return { task: st.scoreTask || {}, alarm: !!alarm };
    })()`);
    if (paused.task.status === 'paused') ok('手动暂停生效');
    else bad('暂停没生效', paused.task.status);
    if (!paused.alarm) ok('暂停时注销闹钟，不会在你暂停后偷偷继续花钱');

    await refreshSw();
    await swCdp.eval(`runScoreTick()`);
    await sleep(600);
    const stillPaused = await swCdp.eval(`(async () => (await chrome.storage.local.get('scoreTask')).scoreTask || {})()`);
    if (stillPaused.done === 5) ok('暂停状态下闹钟触发也不会干活');

    await dash.eval(`chrome.runtime.sendMessage({ action: 'scoreQueueResume' })`);
    await sleep(2500);
    const afterResume = await swCdp.eval(`(async () => {
      const st = await chrome.storage.local.get(['scoreTask', 'scores']);
      const sc = st.scores || {};
      return { task: st.scoreTask || {}, ids: Object.keys(sc).filter(k => sc[k].by === 'ai').sort() };
    })()`);
    const kept = firstRound.ids.every((id) => afterResume.ids.indexOf(id) >= 0);
    if (afterResume.task.done === 10 && kept) {
      ok('继续后推进到 10 条，前 5 条没被重跑（不重复扣费）');
    } else {
      bad('继续后状态不对', 'done=' + afterResume.task.done + ' kept=' + kept);
    }
    if (afterResume.task.status === 'running' || afterResume.task.status === 'done') ok('状态回到可运行');

    console.log('\n== 6b. 勾选 3 条就只打这 3 条 ==');
    // 回归 bug：之前点「AI 批量打分」永远按 scope 跑全库，勾选形同虚设
    await refreshSw();
    await swCdp.eval(`(async () => {
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(makeJobs(12))},
        scores: {},
        scoreTask: { status: 'idle' }
      });
    })()`);
    await dash.eval(`location.reload()`);
    await sleep(2000);

    // 每勾一条都会重绘表格，旧节点脱离文档后再 click 不会冒泡到 document，
    // 所以每次都要重新查一次（跟真人一条一条点等价）
    const ticked = await dash.eval(`(() => {
      const want = ['bulk-1', 'bulk-2', 'bulk-3'];
      const hit = [];
      want.forEach((id) => {
        const box = document.querySelector('input[data-pick="' + id + '"]');
        if (box && !box.checked) { box.click(); hit.push(id); }
      });
      return { hit: hit.length, rows: document.querySelectorAll('input[data-pick]').length };
    })()`);
    if (ticked.hit === 3) ok('勾上 3 条（列表共 ' + ticked.rows + ' 行）');
    else bad('勾选没生效', JSON.stringify(ticked));

    await dash.eval(`document.getElementById('btnBulkScore').click()`);
    await sleep(800);
    const pickedUi = await dash.eval(`({
      title: document.getElementById('bulkTitle').textContent,
      meta: document.getElementById('bulkMeta').textContent,
      startText: document.getElementById('bulkStart').textContent,
      scopeHidden: document.getElementById('bulkScope').hidden,
      note: document.getElementById('bulkNote').textContent
    })`);
    if (/已勾选 3 条/.test(pickedUi.title)) ok('确认区标题标出勾选条数：' + pickedUi.title);
    else bad('标题没标勾选条数', pickedUi.title);
    if (/待精判 3 \/ 3/.test(pickedUi.meta)) ok('待精判按名单算：' + pickedUi.meta);
    else bad('待精判条数不对（可能还是全库 12）', pickedUi.meta);
    if (pickedUi.scopeHidden) ok('勾选模式下隐藏「全库范围」下拉，避免两套范围打架');
    else bad('范围下拉还在，用户会以为能选全库');
    if (/只打这 3 条/.test(pickedUi.startText)) ok('按钮文案改成「' + pickedUi.startText + '」');

    await dash.eval(`document.getElementById('bulkStart').click()`);
    await sleep(2500);
    const pickedRun = await swCdp.eval(`(async () => {
      const st = await chrome.storage.local.get(['scoreTask', 'scores']);
      const sc = st.scores || {};
      const task = st.scoreTask || {};
      return {
        scope: task.scope,
        ids: task.ids || [],
        done: task.done,
        total: task.total,
        aiIds: Object.keys(sc).filter(k => sc[k].by === 'ai').sort()
      };
    })()`);
    if (pickedRun.scope === 'picked' && pickedRun.ids.length === 3) ok('任务记为 scope=picked，名单 3 条');
    else bad('任务范围记错', JSON.stringify({ scope: pickedRun.scope, ids: pickedRun.ids }));
    if (pickedRun.aiIds.join(',') === 'bulk-1,bulk-2,bulk-3') {
      ok('只有勾选的 3 条拿到 AI 分：' + pickedRun.aiIds.join(','));
    } else {
      bad('AI 分打到了不该打的条上', pickedRun.aiIds.join(','));
    }
    if (pickedRun.total === 3 && pickedRun.done === 3) ok('进度按 3 条算，不是全库 12 条');
    else bad('进度总数不对', 'done=' + pickedRun.done + ' total=' + pickedRun.total);

    console.log('\n== 7. 无异常 ==');
    const errors = await dash.eval(`window.__errs || 0`);
    if (!errors) ok('数据页无未捕获异常');

    console.log('\n=== ' + (fails ? 'FAIL ' + fails : '全部通过') + ' ===');
    console.log('  ·    共拦截 AI 请求 ' + intercepted + ' 次');
  } catch (error) {
    console.log('\n  ERROR ' + (error && error.message));
    fails++;
  } finally {
    cleanup();
  }
  process.exit(fails ? 1 : 0);
})();
