#!/usr/bin/env node
/**
 * dev/e2e-chat-notify.js — 新消息提醒的端到端验证（真实 Chrome + 假 BOSS 聊天页）
 *
 * 验的是完整链路：
 *   1. 聊天页（/web/geek/chat）首扫建立基线：历史未读只上角标，不弹通知；
 *   2. 会话列表未读数增加 / 预览变化 → 后台收到 chatScan → 弹通知 + 更新角标；
 *   3. 关键词过滤只放行命中的；关掉总开关不弹通知且角标清空；
 *   4. 当前打开的会话里对方发来新消息（列表没变化）也能触发；
 *   5. 通知点击背后会调的 chatOpen：按 key/姓名点开对应会话行；
 *   6. options.html 的「新消息提醒」卡片能读取配置与扫描诊断。
 *
 * 跑法：node dev/e2e-chat-notify.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9431;

let fails = 0;
let checks = 0;
const ok = (m) => { checks++; console.log('  PASS ' + m); };
const bad = (m, extra) => { checks++; fails++; console.log('  FAIL ' + m + (extra ? ' → ' + extra : '')); };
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

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < (timeoutMs || 4000)) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) { last = null; }
    await sleep(150);
  }
  throw new Error('等待超时: ' + (label || '条件'));
}

// ---------------- 伪造聊天页 ----------------
// 结构照真站（2026-05 实测）：.friend-content 会话行 / .badge-count 未读 /
// .chat-record > .message-item.item-friend|.item-myself > .message-content > .text
const chatPage = () => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>BOSS直聘 - 消息</title>
<style>
  .friend-content { padding: 8px; border-bottom: 1px solid #eee; cursor: pointer; }
  .badge-count { color: #fff; background: #f00; border-radius: 8px; padding: 0 5px; }
</style></head><body>
<div class="chat-user v2">
  <div class="user-list"><div class="user-list-content"><div class="friend-content-warp">
    <div class="friend-content" data-id="a">
      <span class="time">12:01</span>
      <span class="geek-name">刘女士</span>
      <span class="company-name">测试科技</span>
      <div class="last-message" id="prev-a">你好，在吗</div>
      <span class="badge-count" id="badge-a">1</span>
    </div>
    <div class="friend-content" data-id="b">
      <span class="time">昨天</span>
      <span class="geek-name">王先生</span>
      <span class="company-name">另一家公司</span>
      <div class="last-message" id="prev-b">我发的消息</div>
    </div>
  </div></div></div>
</div>
<div class="conversation-main">
  <div class="name-box"><span class="base-name">刘女士</span></div>
  <div class="chat-record" id="record">
    <div class="message-item item-myself"><div class="message-content"><div class="text">您好，看看我的简历</div></div></div>
    <div class="message-item item-friend"><div class="message-content"><div class="text">你好，在吗</div></div></div>
  </div>
</div>
<script>
  document.addEventListener('click', function (e) {
    var row = e.target && e.target.closest ? e.target.closest('.friend-content') : null;
    if (row) window.__clickedRow = row.getAttribute('data-id');
  });
  // 模拟首屏分批渲染：900ms 后才冒出一条带 2 条未读的历史会话，
  // 它必须被 5 秒稳定期静默吸收，不能弹成新消息。
  setTimeout(function () {
    var wrap = document.querySelector('.friend-content-warp');
    var row = document.createElement('div');
    row.className = 'friend-content';
    row.setAttribute('data-id', 'late');
    row.innerHTML = '<span class="time">昨天</span><span class="geek-name">赵经理</span>' +
      '<span class="company-name">第三家公司</span>' +
      '<div class="last-message">首屏晚到的历史会话</div><span class="badge-count">2</span>';
    wrap.appendChild(row);
  }, 900);
</script>
</body></html>`;

(() => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-chat-notify-' + Date.now());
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
      const body = chatPage();
      await zhipin.send('Fetch.fulfillRequest', {
        requestId: p.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(body).toString('base64')
      }).catch(() => {});
    });
    await zhipin.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    await zhipin.send('Page.navigate', { url: 'https://www.zhipin.com/web/geek/chat' });
    await sleep(2600);

    const driver = await Cdp.openPage(`chrome-extension://${EXT}/options.html`);
    await sleep(900);

    const readState = () => driver.eval(`(async () => {
      const s = await chrome.storage.local.get(['chatWatchState', 'chatNotify', 'chatNotifyRecent']);
      const badge = await chrome.action.getBadgeText({});
      const notes = await new Promise((r) => { try { chrome.notifications.getAll((all) => { void chrome.runtime.lastError; r(all || {}); }); } catch (e) { r({}); } });
      return { state: s.chatWatchState || null, cfg: s.chatNotify || null, badge, noteKeys: Object.keys(notes).sort() };
    })()`);
    const setCfg = (cfg) => driver.eval(`chrome.storage.local.set({ chatNotify: ${JSON.stringify(cfg)} })`);
    const pageEval = (expr) => zhipin.eval(expr);

    console.log('\n== 1. 首扫基线：历史未读只上角标、不弹通知 ==');
    let snap = await waitFor(async () => {
      const s = await readState();
      return s.state && s.state.diag && s.state.diag.rows === 3 ? s : null;
    }, 5000, '首扫写入状态');
    if (snap.state.diag.rows === 3) ok('扫到 3 个会话（含稳定期内晚到的那个）');
    else bad('会话数不对', JSON.stringify(snap.state.diag));
    if (snap.state.diag.unread === 3) ok('未读总数 = 3（首扫 1 + 稳定期内晚到的 2 条历史未读）');
    else bad('未读总数不对', JSON.stringify(snap.state.diag));
    if (snap.state.diag.sample[2] && snap.state.diag.sample[2].name === '赵经理' && snap.state.diag.sample[2].unread === 2) ok('稳定期内晚到的会话已吸收进基线（赵经理/2）');
    else bad('晚到的会话没进基线', JSON.stringify(snap.state.diag.sample));
    if (snap.state.diag.sample[0] && snap.state.diag.sample[0].name === '刘女士') ok('样例姓名识别为 刘女士');
    else bad('姓名抽取不对', JSON.stringify(snap.state.diag.sample));
    if (snap.state.diag.sample[0] && snap.state.diag.sample[0].preview === '你好，在吗') ok('样例预览识别为「你好，在吗」');
    else bad('预览抽取不对', JSON.stringify(snap.state.diag.sample));
    if (snap.state.diag.sample[0] && snap.state.diag.sample[0].company === '测试科技') ok('样例公司识别为 测试科技');
    else bad('公司抽取不对', JSON.stringify(snap.state.diag.sample));
    if (snap.state.diag.sample[0] && snap.state.diag.sample[0].unread === 1) ok('样例未读 = 1');
    else bad('未读角标抽取不对', JSON.stringify(snap.state.diag.sample));
    if (!snap.state.lastNotify) ok('首扫不弹历史未读');
    else bad('首扫不该有通知', JSON.stringify(snap.state.lastNotify));
    if (snap.badge === '3') ok('图标角标 = 3（未读总数）');
    else bad('角标不对', snap.badge);
    if (!snap.noteKeys.some((k) => k.indexOf('bzp-chat-') === 0)) ok('没有残留通知');
    else bad('不该有通知', JSON.stringify(snap.noteKeys));

    // 首屏 5 秒稳定期：期间陆续渲染出来的历史会话/历史未读都只吸收进基线
    info('等待首屏 5 秒稳定期结束…');
    await sleep(5400);

    console.log('\n== 2. 列表未读增加 + 预览变化 → 通知 + 角标 ==');
    await pageEval(`(() => {
      document.getElementById('badge-a').textContent = '2';
      document.getElementById('prev-a').textContent = '方便明天面试吗？';
    })()`);
    snap = await waitFor(async () => {
      const s = await readState();
      return s.state.lastNotify && s.state.lastNotify.preview === '方便明天面试吗？' ? s : null;
    }, 5000, '新消息通知');
    if (snap.state.lastNotify.title.indexOf('刘女士') !== -1) ok('通知标题含发件人 刘女士');
    else bad('通知标题不对', snap.state.lastNotify.title);
    if (snap.state.lastNotify.title.indexOf('测试科技') !== -1) ok('通知标题含公司 测试科技');
    else bad('通知标题缺公司', snap.state.lastNotify.title);
    if (snap.state.lastNotify.message === '方便明天面试吗？') ok('通知正文是新消息预览');
    else bad('通知正文不对', snap.state.lastNotify.message);
    if (snap.state.lastNotify.error) bad('通知发送报错', snap.state.lastNotify.error);
    else ok('notifications.create 未报错');
    if (snap.state.unread === 4 && snap.badge === '4') ok('角标跟进到 4（刘女士 2 + 赵经理 2）');
    else bad('角标没更新', JSON.stringify({ unread: snap.state.unread, badge: snap.badge }));
    if (snap.state.lastNotify.tabId != null) ok('通知记录了聊天页 tabId=' + snap.state.lastNotify.tabId);
    else bad('通知缺 tabId');
    if (snap.noteKeys.some((k) => k.indexOf('bzp-chat-') === 0)) ok('系统通知里有对应记录：' + snap.noteKeys.filter((k) => k.indexOf('bzp-chat-') === 0).join(','));
    else info('headless 下 notifications.getAll 为空（create 回调未报错，真机由系统展示）');

    console.log('\n== 3. 关键词过滤 ==');
    await setCfg({ enabled: true, keywords: ['面试'] });
    await sleep(400);
    const beforeFilter = (await readState()).state.lastNotify;
    await pageEval(`(() => {
      document.getElementById('badge-a').textContent = '3';
      document.getElementById('prev-a').textContent = '简历发我一下';
    })()`);
    await sleep(1400);
    snap = await readState();
    if (snap.state.unread === 5 && snap.badge === '5') ok('未读/角标照常更新到 5（过滤只影响通知）');
    else bad('过滤时角标应继续更新', JSON.stringify({ unread: snap.state.unread, badge: snap.badge }));
    if (snap.state.lastNotify && snap.state.lastNotify.preview === beforeFilter.preview) ok('未命中关键词不弹通知（lastNotify 没变）');
    else bad('未命中关键词却弹了通知', JSON.stringify(snap.state.lastNotify));
    await pageEval(`(() => {
      document.getElementById('badge-a').textContent = '4';
      document.getElementById('prev-a').textContent = '明天下午面试可以吗';
    })()`);
    snap = await waitFor(async () => {
      const s = await readState();
      return s.state.lastNotify && s.state.lastNotify.preview === '明天下午面试可以吗' ? s : null;
    }, 5000, '命中关键词通知');
    if (snap.state.lastNotify && !snap.state.lastNotify.error) ok('命中关键词「面试」→ 弹通知');
    else info('命中关键词事件已放行（通知记录见下）: ' + JSON.stringify(snap.state.lastNotify));

    console.log('\n== 4. 关闭总开关 → 不弹通知、角标清空 ==');
    await setCfg({ enabled: false, keywords: [] });
    await sleep(400);
    const beforeOff = (await readState()).state.lastNotify;
    await pageEval(`(() => {
      document.getElementById('badge-a').textContent = '5';
      document.getElementById('prev-a').textContent = '关了还会弹吗';
    })()`);
    await sleep(1400);
    snap = await readState();
    if (snap.state.lastNotify && beforeOff && snap.state.lastNotify.preview === beforeOff.preview) ok('关闭后不弹通知');
    else bad('关闭后仍然弹了通知', JSON.stringify(snap.state.lastNotify));
    if (snap.badge === '' && snap.state.unread === 0) ok('关闭后角标清空');
    else bad('关闭后角标没清', JSON.stringify({ badge: snap.badge, unread: snap.state.unread }));

    console.log('\n== 5. 当前打开会话里对方新增消息（列表无变化） ==');
    await setCfg({ enabled: true, keywords: [] });
    await sleep(300);
    await pageEval(`(() => {
      const item = document.createElement('div');
      item.className = 'message-item item-friend';
      item.innerHTML = '<div class="message-content"><div class="text">当前会话里的新回复</div></div>';
      document.getElementById('record').appendChild(item);
    })()`);
    snap = await waitFor(async () => {
      const s = await readState();
      return s.state.lastNotify && s.state.lastNotify.preview === '当前会话里的新回复' ? s : null;
    }, 5000, '当前会话新消息通知');
    if (snap.state.lastNotify.title.indexOf('刘女士') !== -1) ok('当前会话通知标题带会话名 刘女士');
    else bad('当前会话通知标题不对', snap.state.lastNotify.title);

    console.log('\n== 6. chatOpen：点通知后按 key 点开对应会话行 ==');
    const opened = await driver.eval(`(async () => {
      const tabs = await chrome.tabs.query({ url: 'https://www.zhipin.com/*' });
      const tab = tabs.find((t) => /\\/web\\/geek\\/chat/.test(t.url));
      if (!tab) return { ok: false, reason: 'no chat tab' };
      const reply = await chrome.tabs.sendMessage(tab.id, { action: 'chatOpen', key: '王先生|另一家公司', name: '王先生' });
      return { ok: true, reply: reply };
    })()`);
    if (opened.ok && opened.reply && opened.reply.ok) ok('content 回答 chatOpen ok=true');
    else bad('chatOpen 失败', JSON.stringify(opened));
    const clicked = await pageEval(`window.__clickedRow || ''`);
    if (clicked === 'b') ok('点开的是 王先生 那一行（data-id=b）');
    else bad('点错会话行', clicked);

    console.log('\n== 7. options 页「新消息提醒」卡片 ==');
    const ui = await driver.eval(`(() => {
      const card = document.getElementById('notifyCard');
      const toggle = document.getElementById('fChatNotify');
      const kw = document.getElementById('fChatKeywords');
      const state = document.getElementById('chatNotifyState');
      const hint = document.getElementById('chatDiagHint');
      return card ? {
        exists: true, checked: toggle.checked, keywords: kw.value,
        state: state.textContent, hint: hint.textContent
      } : { exists: false };
    })()`);
    if (ui.exists) ok('options 页有 #notifyCard');
    else bad('options 缺卡片');
    if (ui.checked === true) ok('开关状态从 storage 读回 = 勾选');
    else bad('开关状态不对', String(ui.checked));
    if (ui.state === '监听中') ok('监听状态显示「监听中」');
    else bad('监听状态不对', ui.state);
    if (ui.hint.indexOf('3 个会话') !== -1) ok('诊断行含扫描结果：' + ui.hint);
    else bad('诊断行缺扫描结果', ui.hint);

    console.log('\n== 8. 测试通知按钮 ==');
    const testReply = await driver.eval(`new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: 'chatTestNotify' }, (reply) => { void chrome.runtime.lastError; resolve(reply || null); });
    })`);
    if (testReply && testReply.success) ok('chatTestNotify 返回 success');
    else bad('测试通知失败', JSON.stringify(testReply));

    // 等一次心跳，确认状态落盘稳定
    await sleep(500);
    const finalSnap = await readState();
    if (finalSnap.state.diag && finalSnap.state.diag.rows === 3) ok('最终诊断仍为 3 个会话');
    else bad('最终状态异常', JSON.stringify(finalSnap.state.diag));

    console.log('\n' + (fails === 0 ? 'ALL PASS' : 'FAILED') + ' · ' + checks + ' 项 · 失败 ' + fails);
    zhipin.close();
    driver.close();
    cleanup();
    process.exit(fails === 0 ? 0 : 1);
  })().catch((e) => {
    console.error('E2E 异常：', e && e.stack || e);
    cleanup();
    process.exit(1);
  });
})();
