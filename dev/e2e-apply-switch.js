#!/usr/bin/env node
/**
 * dev/e2e-apply-switch.js — 批量沟通遇到「同一位 Boss 已沟通过，是否就新职位继续沟通」弹窗
 *
 * 还原线上现象：点「立即沟通」后 BOSS 整页跳到聊天页并弹该确认框，
 * 旧详情页的 content script 被销毁，队列必须由聊天页接管才能继续推进。
 *
 * 覆盖两条分支：
 *   1) 点「沟通新职位」后 BOSS 自动就新职位发出招呼语（会话新增己方消息）；
 *   2) 点「沟通新职位」后只切换职位并在聊天框等待（扩展填话术并发送）。
 * 另验一条安全边界：没有活跃任务时，聊天页不会替用户点这个弹窗。
 *
 * 跑法：node dev/e2e-apply-switch.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const CDP_PORT = 9441;
const HTTPS_PORT = 9444;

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
    const t = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
    const cdp = await Cdp.connect(t.webSocketDebuggerUrl);
    cdp.targetId = t.id;
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    return cdp;
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    const call = new Promise((res, rej) => this.pending.set(id, { res, rej }));
    const guard = new Promise((res, rej) => {
      setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(method + ' 10s 无响应'));
      }, 10000);
    });
    return Promise.race([call, guard]);
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error');
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
}

async function waitCdp() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (r.ok) return r.json();
    } catch (e) { /* 还没起来 */ }
    await sleep(300);
  }
  throw new Error('CDP 未就绪');
}

function makeCert(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=www.zhipin.com', '-keyout', key, '-out', cert
  ], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

const TASKS = [
  {
    id: 'job-1',
    title: 'Java开发工程师（MES方向）',
    company: '创世纪',
    text: '您好，我是何先生，8 年 Java 后端经验，方便聊聊吗？'
  },
  {
    id: 'job-2',
    title: '后端架构师',
    company: '另一家',
    text: '您好，看到贵司在招后端架构师，方便沟通吗？'
  }
];

function jobHtml(id) {
  const job = TASKS.find((t) => t.id === id) || TASKS[0];
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>伪造详情页 ${id}</title>
<style>body{font:14px/1.6 sans-serif;padding:24px}</style></head>
<body>
  <h1>${job.title}</h1>
  <div class="job-op"><a class="btn btn-startchat" href="javascript:void 0">立即沟通</a></div>
  <script>
    window.__btnClicks = 0;
    document.querySelector('.btn-startchat').addEventListener('click', function () {
      window.__btnClicks++;
      // 同一位 Boss 之前聊过别的岗位：BOSS 整页跳到聊天页并弹「是否就新职位继续沟通」
      setTimeout(function () {
        location.href = 'https://www.zhipin.com/web/geek/chat?job=${id}';
      }, 150);
    });
  <\/script>
</body></html>`;
}

function chatHtml(jobId) {
  const job = TASKS.find((t) => t.id === jobId) || TASKS[0];
  const autoSend = jobId === 'job-1';
  const preset = '您好，我对这个新职位很感兴趣';
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>伪造聊天页</title>
<style>
body{font:14px/1.6 sans-serif;padding:24px}
.dialog-wrap{position:fixed;inset:0;background:rgba(0,0,0,.35)}
.dialog{position:absolute;left:50%;top:28%;transform:translateX(-50%);background:#222;color:#fff;padding:20px;width:420px;border-radius:8px}
.dialog-foot{margin-top:14px;text-align:right}
.dialog-foot button+button{margin-left:8px}
.chat-record{border:1px solid #ccc;padding:10px;min-height:120px;margin-bottom:12px}
.message-item{margin:4px 0}
.chat-input{border:1px solid #ccc;padding:8px;min-height:40px}
</style></head>
<body>
  <div class="chat-record">
    <div class="message-item item-friend"><div class="message-content"><span class="text">您好，这个岗位还在招吗？</span></div></div>
    <div class="message-item item-myself"><div class="message-content"><span class="text">旧岗位的招呼语</span></div></div>
  </div>
  <div class="chat-input"><div contenteditable="true"></div></div>
  <button class="send-message" type="button">发送</button>
  <script>
    window.__switchClicks = 0;
    window.__sendClicks = 0;
    window.__setSaw = 0;
    var JOB = ${JSON.stringify(jobId)};
    var AUTO_SEND = ${autoSend};
    var PRESET = ${JSON.stringify(preset)};
    function ping(name, extra) {
      var q = 'name=' + encodeURIComponent(name) + '&job=' + encodeURIComponent(JOB) + (extra ? '&extra=' + encodeURIComponent(extra) : '');
      try { fetch('https://www.zhipin.com/__ev?' + q).catch(function () {}); } catch (e) {}
    }
    setTimeout(function () {
      var wrap = document.createElement('div');
      wrap.className = 'dialog-wrap';
      wrap.innerHTML = '<div class="dialog">' +
        '<div class="dialog-title">温馨提示</div>' +
        '<div class="dialog-body">您与该Boss已沟通过，是否就新职位 ${job.title} 继续沟通？</div>' +
        '<div class="dialog-tip">注：更换沟通职位将通知Boss</div>' +
        '<div class="dialog-foot"><button class="btn-cancel" type="button">取消</button><button class="btn-ok" type="button">沟通新职位</button></div>' +
        '</div>';
      wrap.querySelector('.btn-cancel').addEventListener('click', function () { wrap.remove(); });
      wrap.querySelector('.btn-ok').addEventListener('click', function () {
        window.__switchClicks++;
        ping('switch-click', String(window.__switchClicks));
        wrap.remove();
        if (!AUTO_SEND) return;
        // 模拟 BOSS 自动就新职位发出预设招呼语
        setTimeout(function () {
          var item = document.createElement('div');
          item.className = 'message-item item-myself';
          item.innerHTML = '<div class="message-content"><span class="text">' + PRESET + '</span></div>';
          document.querySelector('.chat-record').appendChild(item);
          ping('auto-send', PRESET);
        }, 250);
      });
      document.body.appendChild(wrap);
    }, 650);
    document.querySelector('.send-message').addEventListener('click', function () {
      var editor = document.querySelector('.chat-input [contenteditable="true"]');
      var text = (editor.textContent || '').trim();
      if (!text) return;
      window.__sendClicks++;
      ping('editor-send', text);
      var item = document.createElement('div');
      item.className = 'message-item item-myself';
      item.innerHTML = '<div class="message-content"><span class="text"></span></div>';
      item.querySelector('.text').textContent = text;
      document.querySelector('.chat-record').appendChild(item);
      editor.textContent = '';
    });
  <\/script>
</body></html>`;
}

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const tmpDir = path.join(os.tmpdir(), 'wb-e2e-switch-' + Date.now());
  const profileDir = path.join(tmpDir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  info('扩展 ID: ' + EXT);

  const events = [];
  const jobHits = [];
  const server = https.createServer(makeCert(tmpDir), (req, res) => {
    const url = new URL(req.url, 'https://www.zhipin.com');
    if (url.pathname === '/__ev') {
      events.push({ name: url.searchParams.get('name') || '', job: url.searchParams.get('job') || '', extra: url.searchParams.get('extra') || '' });
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (url.pathname.startsWith('/web/geek/chat')) {
      const jobId = url.searchParams.get('job') || 'job-1';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(chatHtml(jobId));
      return;
    }
    const id = (url.pathname.match(/job_detail\/([^.]+)\.html/) || [])[1] || 'unknown';
    if (id !== 'unknown') jobHits.push(id);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(jobHtml(id));
  });
  await new Promise((resolve) => server.listen(HTTPS_PORT, '127.0.0.1', resolve));
  info(`本地 HTTPS :${HTTPS_PORT} 冒充 www.zhipin.com`);

  const child = spawn(bin, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
    '--ignore-certificate-errors', '--no-proxy-server',
    `--host-resolver-rules=MAP www.zhipin.com 127.0.0.1:${HTTPS_PORT}`,
    '--user-data-dir=' + profileDir,
    '--disable-extensions-except=' + ROOT,
    '--load-extension=' + ROOT,
    '--remote-debugging-port=' + CDP_PORT,
    'about:blank'
  ], { stdio: 'ignore' });

  const cleanup = () => {
    try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  };
  process.on('exit', cleanup);

  try {
    await waitCdp();
    await sleep(700);

    const seed = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1300);
    await seed.eval(`(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(TASKS.map((t) => ({ id: t.id, title: t.title, company: t.company, salary: '20-30K', salaryStatus: 'ok', location: '深圳', skills: [], url: 'https://www.zhipin.com/job_detail/' + t.id + '.html' })))},
        greeted: {}, scores: {}, applyLog: {},
        applyConfig: { allowSameCompany: true, dwellMin: 1000, dwellMax: 1100 }
      });
      return true;
    })()`);

    console.log('\n== 1. 安全边界：没有活跃任务时，聊天页不替用户点「沟通新职位」 ==');
    const manualChat = await Cdp.openPage('https://www.zhipin.com/web/geek/chat?job=job-1');
    await sleep(2600);
    const manual = await manualChat.eval(`({
      clicks: window.__switchClicks || 0,
      hasDialog: !!document.querySelector('.btn-ok')
    })`);
    if (manual.hasDialog && manual.clicks === 0) ok('弹窗仍在且没被代点（无活跃任务）');
    else bad('误点了别人的弹窗', JSON.stringify(manual));
    manualChat.close();
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${manualChat.targetId}`).catch(() => {});
    await sleep(400);

    console.log('\n== 2. 启动批量队列（2 条都会遇到换职位弹窗）==');
    const started = await seed.eval(`(async () => {
      const win = await chrome.windows.getCurrent();
      return chrome.runtime.sendMessage({
        action: 'applyStart',
        windowId: win && win.id,
        items: ${JSON.stringify(TASKS.map((t) => ({ id: t.id, url: 'https://www.zhipin.com/job_detail/' + t.id + '.html', company: t.company, title: t.title, text: t.text })))}
      });
    })()`);
    if (started && started.success) ok('applyStart 已启动');
    else bad('启动失败', JSON.stringify(started));

    // 轮询队列跑完（两条都不是秒点：1s 停留 + 换页 + 弹窗 + 确认）
    const deadline = Date.now() + 45000;
    let finalState = null;
    while (Date.now() < deadline) {
      finalState = await seed.eval(`(async () => {
        const st = await chrome.storage.local.get(['applyTask', 'greeted', 'greetActive', 'logs']);
        return {
          task: st.applyTask || {},
          greeted: st.greeted || {},
          greetActive: st.greetActive || {},
          logs: (st.logs || []).map((item) => String(item.m || ''))
        };
      })()`);
      if (finalState.task && finalState.task.status === 'done') break;
      if (finalState.task && finalState.task.status === 'paused') break;
      await sleep(500);
    }
    // 任务状态先落盘、收尾汇总日志随后写，等一拍再读侧边栏日志避免竞态
    await sleep(700);
    finalState = await seed.eval(`(async () => {
      const st = await chrome.storage.local.get(['applyTask', 'greeted', 'greetActive', 'logs']);
      return {
        task: st.applyTask || {},
        greeted: st.greeted || {},
        greetActive: st.greetActive || {},
        logs: (st.logs || []).map((item) => String(item.m || ''))
      };
    })()`);

    const t = finalState.task || {};
    if (t.status === 'done') ok('任务收尾为 done（不再卡在 waiting）');
    else bad('任务没跑完', JSON.stringify({ status: t.status, pauseReason: t.pauseReason, cursor: t.cursor, result: t.result }));

    console.log('\n== 3. 两条都推进并如实记账 ==');
    if (jobHits.join(' → ') === 'job-1 → job-2') ok('完成后自动导航到下一条：' + jobHits.join(' → '));
    else bad('导航顺序不对', jobHits.join(' → '));
    const r1 = t.result && t.result['job-1'];
    if (r1 && r1.status === 'greeted') ok('job-1 记为 greeted（' + r1.reason + '）');
    else bad('job-1 结果不对', JSON.stringify(r1));
    if (r1 && r1.reason === 'preset-mismatch' && String(r1.sent || '').indexOf('我对这个新职位很感兴趣') >= 0) {
      ok('job-1 读回了 BOSS 就新职位实际发出的预设语');
    } else {
      bad('job-1 实际文案没记下', JSON.stringify(r1));
    }
    const r2 = t.result && t.result['job-2'];
    if (r2 && r2.status === 'greeted' && r2.reason === 'auto-send') ok('job-2 记为 greeted（切换后由扩展填话术并发送）');
    else bad('job-2 结果不对', JSON.stringify(r2));
    if (finalState.greeted && finalState.greeted['job-1'] && finalState.greeted['job-2']) ok('greeted 表两条都写入（防重复骚扰）');
    else bad('greeted 漏写', JSON.stringify(finalState.greeted));
    if (Object.keys(finalState.greetActive || {}).length === 0) ok('greetActive 已清空，不留跨页脏数据');
    else bad('greetActive 残留', JSON.stringify(finalState.greetActive));

    console.log('\n== 4. 页面行为：两次弹窗都由扩展代点，且各走对应发送分支 ==');
    const switchEvents = events.filter((e) => e.name === 'switch-click');
    if (switchEvents.length === 2 && switchEvents[0].job === 'job-1' && switchEvents[1].job === 'job-2') {
      ok('两次「沟通新职位」各代点 1 次：' + switchEvents.map((e) => e.job).join(' → '));
    } else bad('弹窗点击次数不对', JSON.stringify(switchEvents));
    const autoEv = events.find((e) => e.name === 'auto-send' && e.job === 'job-1');
    if (autoEv && autoEv.extra === '您好，我对这个新职位很感兴趣') ok('job-1：BOSS 自动发出预设语');
    else bad('job-1 没走自动发送分支', JSON.stringify(events));
    const editorEv = events.find((e) => e.name === 'editor-send' && e.job === 'job-2');
    if (editorEv && editorEv.extra === TASKS[1].text) ok('job-2：扩展把任务话术填进聊天框并发送');
    else bad('job-2 没走填话术分支', JSON.stringify(events));

    console.log('\n== 5. 侧边栏日志留痕 ==');
    const need = [
      ['接管提示', /同一位 Boss 已沟通过 → 自动点「沟通新职位」/],
      ['第 1 条结果', /^沟通 1\/2 · 已发送/],
      ['第 2 条结果', /^沟通 2\/2 · 已发送/],
      ['收尾汇总', /^批量 · 结束 · 发出 2/]
    ];
    const miss = need.filter(([, re]) => !finalState.logs.some((l) => re.test(l)));
    if (!miss.length) ok('日志齐全：接管提示 / 两条结果 / 结束汇总');
    else bad('日志缺项', '缺 ' + miss.map(([n]) => n).join('、'));
    finalState.logs.filter((l) => /^批量 · |^沟通 /.test(l)).forEach((l) => info('  ' + l));

    console.log('\n' + (fails === 0 ? '全部通过' : fails + ' 项失败'));
  } catch (error) {
    bad('脚本异常', error && error.stack || error);
    console.log('\n' + fails + ' 项失败');
  } finally {
    try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/all`); } catch (e) { /* ignore */ }
    cleanup();
    process.exit(fails === 0 ? 0 : 1);
  }
})();
