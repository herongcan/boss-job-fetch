#!/usr/bin/env node
/**
 * dev/e2e-apply.js — 批量沟通（B 档）端到端验证
 *
 * 账号还封着，没法上真站，所以用「本地 HTTPS + host 映射」把 www.zhipin.com
 * 指向本机服务：后台照常建标签页、照常导航，content script 也照常注入，
 * 只是页面内容是我们伪造的。这样跑的是真链路，不是桩。
 *
 * 验的是：勾选 → 确认面板 → 开始 → 逐条导航填话术 → 用户按 Enter → 游标推进 → 下一条。
 * 不验的：选择器在真实 BOSS DOM 上是否命中（那只能等解封）。
 *
 * 跑法：node dev/e2e-apply.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const CDP_PORT = 9418;
const HTTPS_PORT = 9443;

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
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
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

// 伪造详情页：按钮先在，聊天框点开 400ms 后才插入，顺便验证 waitFor 真在等
function pageHtml(jobId) {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>伪造详情页 ${jobId}</title>
<style>body{font:14px/1.6 sans-serif;padding:24px}</style></head>
<body>
  <h1>${jobId}</h1>
  <div class="job-op"><a class="btn btn-startchat" href="javascript:void 0">立即沟通</a></div>
  <script>
    window.__jobId = ${JSON.stringify(jobId)};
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
        // 只有真人（或脚本代按）才会触发；扩展自己不该碰这里
        send.addEventListener('click', function () { window.__sentCount++; });
        wrap.appendChild(send);
        document.body.appendChild(wrap);
      }, 400);
    });
  <\/script>
</body></html>`;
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

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const tmpDir = path.join(os.tmpdir(), 'wb-e2e-apply-' + Date.now());
  const profileDir = path.join(tmpDir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  info('扩展 ID: ' + EXT);

  // ---- 本地 HTTPS 冒充 www.zhipin.com ----
  let requested = [];
  const jobHits = [];   // 只记岗位详情，favicon 之类不算
  const server = https.createServer(makeCert(tmpDir), (req, res) => {
    const id = (req.url.match(/job_detail\/([^.]+)\.html/) || [])[1] || 'unknown';
    requested.push(id);
    if (id !== 'unknown') jobHits.push(id);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageHtml(id));
  });
  await new Promise((resolve) => server.listen(HTTPS_PORT, '127.0.0.1', resolve));
  info(`本地 HTTPS :${HTTPS_PORT} 冒充 www.zhipin.com`);

  const child = spawn(bin, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
    '--ignore-certificate-errors',
    // 系统开着 Clash 代理时，www.zhipin.com 会被整包发给代理，host 映射根本轮不到，
    // 必须显式关掉代理，请求才会走本机 DNS 映射
    '--no-proxy-server',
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

  const JOBS = [
    { id: 'job-1', title: 'Java 后端开发工程师', company: '某科技', salary: '30-45K', salaryStatus: 'ok', location: '深圳·南山区', skills: ['Spring Boot'], url: 'https://www.zhipin.com/job_detail/job-1.html' },
    { id: 'job-2', title: '资深 Java 工程师', company: '另一家', salary: '35-50K', salaryStatus: 'ok', location: '深圳·宝安区', skills: ['Java'], url: 'https://www.zhipin.com/job_detail/job-2.html' },
    { id: 'job-3', title: '后端架构师', company: '某科技', salary: '40-60K', salaryStatus: 'ok', location: '深圳·福田区', skills: ['微服务'], url: 'https://www.zhipin.com/job_detail/job-3.html' },
    { id: 'job-4', title: '已关闭的岗位', company: '某公司', salary: '20-30K', salaryStatus: 'ok', location: '深圳', skills: [], detailError: 'closed', url: 'https://www.zhipin.com/job_detail/job-4.html' }
  ];

  try {
    await waitCdp();
    await sleep(800);

    // ---- 造数据 ----
    const seed = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);
    await seed.eval(`(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(JOBS)},
        profile: { titles: ['Java 后端'], years: 8, city: '深圳' },
        profileVersion: 1,
        greetTemplate: '',
        greeted: {},
        scores: {},
        applyLog: {}
      });
      return true;
    })()`);
    await seed.send('Page.reload');
    await sleep(1800);

    console.log('\n== 1. 勾选与按钮状态 ==');
    const before = await seed.eval(`({
      boxes: document.querySelectorAll('input[data-pick]').length,
      disabled: document.getElementById('btnApply').disabled,
      label: document.getElementById('btnApply').textContent
    })`);
    if (before.boxes === 4) ok('每行都有勾选框（4 条）');
    else bad('勾选框数量不对', JSON.stringify(before));
    if (before.disabled) ok('未勾选时按钮禁用');
    else bad('未勾选时按钮应该禁用');
    if (before.label === '批量沟通') ok('按钮文案：批量沟通');
    else bad('按钮文案不对', before.label);

    // 勾两条（job-1 / job-3），job-2 与 job-3 同属"某科技"之外的重复公司会被跳过
    await seed.eval(`(() => {
      for (const id of ['job-1', 'job-2', 'job-3', 'job-4']) {
        const box = document.querySelector('input[data-pick="' + id + '"]');
        box.checked = true;
        box.dispatchEvent(new Event('click', { bubbles: true }));
      }
    })()`);
    await sleep(400);
    const after = await seed.eval(`({
      disabled: document.getElementById('btnApply').disabled,
      label: document.getElementById('btnApply').textContent,
      pickedRows: document.querySelectorAll('tr.picked').length
    })`);
    if (after.label === '批量沟通（4）') ok('按钮显示已选数量：' + after.label);
    else bad('按钮数量不对', after.label);
    if (!after.disabled) ok('勾选后按钮可用');
    else bad('勾选后按钮仍禁用');
    if (after.pickedRows === 4) ok('选中行有视觉标记（4 行）');
    else bad('选中行标记不对', after.pickedRows);

    console.log('\n== 2. 确认面板把自动跳过说清楚 ==');
    await seed.eval(`document.getElementById('btnApply').click()`);
    await sleep(700);
    const confirm = await seed.eval(`({
      hidden: document.getElementById('applyConfirm').hidden,
      meta: document.getElementById('applyConfirmMeta').textContent,
      note: document.getElementById('applyConfirmNote').textContent,
      start: document.getElementById('applyStart').textContent
    })`);
    if (!confirm.hidden) ok('确认面板已展开');
    else bad('确认面板没展开');
    // 4 条里：job-4 已关闭、job-3 与 job-1 同公司 → 实际待处理 2 条
    if (confirm.meta.indexOf('实际待处理 2 条') >= 0) ok('面板写明实际待处理 2 条（' + confirm.meta + '）');
    else bad('待处理数量不对', confirm.meta);
    if (confirm.note.indexOf('已自动跳过 2 条') >= 0) ok('列出了自动跳过的条数');
    else bad('没列跳过条数', confirm.note);
    if (confirm.note.indexOf('发送要你自己按 Enter') >= 0) ok('明确告知发送由用户完成');
    else bad('没有说明发送方式', confirm.note);

    console.log('\n== 3. 开始后自动打开第一个岗位 ==');
    await seed.eval(`document.getElementById('applyStart').click()`);
    await sleep(4000);
    if (jobHits[0] === 'job-1') ok('本地服务收到第一条请求：' + jobHits.join(' → '));
    else bad('没打开 job-1', jobHits.join(' → '));

    const pages = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const jobPage = pages.find((p) => p.url.indexOf('job_detail/job-1') >= 0);
    if (!jobPage) { bad('没找到岗位页 target'); throw new Error('无岗位页'); }
    const page = await Cdp.connect(jobPage.webSocketDebuggerUrl);
    await page.send('Runtime.enable');
    ok('岗位页 target 已连上');

    console.log('\n== 4. 页面被填好，且没有替用户发送 ==');
    await sleep(1500);
    const filled = await page.eval(`(() => {
      const editor = document.querySelector('[contenteditable="true"]');
      // 进度条挂在 documentElement 下（不是 body），用 shadow root 找，避免被页面样式污染
      const hosts = Array.from(document.documentElement.children).filter((el) => el.shadowRoot);
      const hit = hosts.find((el) => (el.shadowRoot.textContent || '').indexOf('第 ') >= 0);
      const banner = hit ? hit.shadowRoot.textContent : '';
      return {
        text: editor ? editor.textContent : '',
        sent: window.__sentCount || 0,
        clicks: window.__btnClicks || 0,
        banner: banner
      };
    })()`);
    if (filled.text && filled.text.indexOf('Java 后端开发工程师') >= 0) ok('话术已填：' + filled.text.slice(0, 26) + '…');
    else bad('话术没填进输入框', JSON.stringify(filled.text));
    if (filled.sent === 0) ok('发送次数 = 0（扩展没有代发）');
    else bad('扩展替用户发了', 'sent=' + filled.sent);
    // 队列是 job-1 / job-2 两条（job-3 同公司、job-4 已关闭被跳过）
    if (filled.banner.indexOf('第 1/2') >= 0) ok('顶部进度条：' + filled.banner.replace(/\s+/g, ' ').trim().slice(0, 28));
    else bad('进度条文案不对', filled.banner);

    console.log('\n== 5. 模拟用户按 Enter → 自动推进下一条 ==');
    await page.eval(`(() => {
      const editor = document.querySelector('[contenteditable="true"]');
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      // 真人按回车后 BOSS 会把输入框清空，这里模拟同样效果
      setTimeout(() => { editor.textContent = ''; }, 200);
    })()`);
    await sleep(4500);

    const advanced = await seed.eval(`(async () => {
      const st = await chrome.storage.local.get(['applyTask', 'greeted']);
      return { task: st.applyTask, greeted: st.greeted };
    })()`);
    const t = advanced.task;
    if (t && t.result['job-1'] && t.result['job-1'].status === 'greeted') ok('job-1 记为 greeted');
    else bad('job-1 结果不对', JSON.stringify(t && t.result));
    if (t && t.cursor === 1) ok('游标推进到 1');
    else bad('游标没推进', String(t && t.cursor));
    if (advanced.greeted && advanced.greeted['job-1']) ok('greeted 表已写入（防重复骚扰）');
    else bad('greeted 表没写', JSON.stringify(advanced.greeted));
    if (jobHits.join(' → ') === 'job-1 → job-2') ok('自动导航到第二条：' + jobHits.join(' → '));
    else bad('导航顺序不对', jobHits.join(' → '));

    console.log('\n== 6. 进度条与计数跟随更新 ==');
    await sleep(1200);
    const ui = await seed.eval(`({
      boxHidden: document.getElementById('applyBox').hidden,
      meta: document.getElementById('applyMeta').textContent,
      note: document.getElementById('applyNote').textContent
    })`);
    if (!ui.boxHidden) ok('数据页显示进度条');
    else bad('进度条没显示');
    if (ui.meta.indexOf('已发送 1') >= 0) ok('计数：' + ui.meta);
    else bad('计数不对', ui.meta);
    // 进度条得真的占了一半宽度，光设 style 不算数
    const bar = await seed.eval(`(() => {
      const fill = document.getElementById('applyFill');
      const track = document.getElementById('applyTrack');
      return { width: fill.getBoundingClientRect().width, track: track.getBoundingClientRect().width };
    })()`);
    if (bar.track > 200 && Math.abs(bar.width / bar.track - 0.5) < 0.06) {
      ok(`进度条填充 ${Math.round(bar.width)}/${Math.round(bar.track)}px（约 50%）`);
    } else {
      bad('进度条宽度不对', JSON.stringify(bar));
    }

    console.log('\n== 7. 暂停后不再自动翻页 ==');
    await seed.eval(`document.getElementById('applyPause').click()`);
    await sleep(1500);
    const paused = await seed.eval(`(async () => {
      const st = await chrome.storage.local.get('applyTask');
      return st.applyTask;
    })()`);
    if (paused.status === 'paused') ok('状态变为 paused');
    else bad('没有暂停', paused.status);
    // 暂停后不应该继续导航新页面
    const beforeCount = jobHits.length;
    await sleep(2500);
    if (jobHits.length === beforeCount) ok('暂停后没有继续导航');
    else bad('暂停后仍在导航', jobHits.join(' → '));

    // 截图留档
    const shotDir = path.join(__dirname, 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    await seed.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await seed.eval(`document.getElementById('applyBox').scrollIntoView({ block: 'center' })`);
    await sleep(500);
    const shot = await seed.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'apply-progress.png'), Buffer.from(shot.data, 'base64'));
    info('截图 → dev/shots/apply-progress.png');

    console.log('\n' + (fails === 0 ? '全部通过' : fails + ' 项失败'));
  } catch (error) {
    bad('脚本异常', error && error.message);
    console.log('\n' + fails + ' 项失败');
  } finally {
    try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/all`); } catch (e) { /* ignore */ }
    cleanup();
    process.exit(fails === 0 ? 0 : 1);
  }
})();
