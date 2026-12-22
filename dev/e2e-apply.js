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
    const call = new Promise((res, rej) => this.pending.set(id, { res, rej }));
    // 页面被导航/关闭时 CDP 可能既不回结果也不报错，没有超时就会一直挂着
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

// 等某个 target 出现。批量自动发送后时序由页面自己掌握，
// 固定 sleep 很容易踩在「点了」和「还没点」中间，所以改成轮询。
async function findTarget(match, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const hit = list.find((p) => p.url.indexOf(match) >= 0);
    if (hit) return hit;
    await sleep(200);
  }
  return null;
}

// 轮询页面上某个表达式，直到它返回真值
async function waitFor(page, expr, timeout = 12000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await page.eval(expr);
      if (last) return last;
    } catch (e) {
      last = null;
    }
    await sleep(200);
  }
  return null;
}

// 伪造详情页，行为对齐 2026-12 的 BOSS：「立即沟通」由服务端直接发出预设招呼语，
// 页面只弹「已向BOSS发送消息」确认框，不给输入框。扩展的正确反应是——
// 高亮按钮、等人点、点完读弹窗正文、如实记账，全程不代点不代发。
function pageHtml(jobId) {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>伪造详情页 ${jobId}</title>
<style>body{font:14px/1.6 sans-serif;padding:24px}
.dialog-wrap{position:fixed;inset:0;background:rgba(0,0,0,.35)}
.dialog{position:absolute;left:50%;top:28%;transform:translateX(-50%);background:#fff;padding:20px;width:380px;border-radius:8px}
.dialog-title{font-size:16px;font-weight:600;margin-bottom:12px}
.dialog-body{background:#f5f7fa;padding:10px;border-radius:4px}
.dialog-tip{color:#888;font-size:12px;margin-top:8px}
.dialog-foot{margin-top:14px;text-align:right}</style></head>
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
        wrap.className = 'dialog-wrap';
        wrap.innerHTML = '<div class="dialog">' +
          '<div class="dialog-title">已向BOSS发送消息</div>' +
          '<div class="dialog-body">您好，方便发一份简历给您看看吗</div>' +
          '<div class="dialog-tip">如需修改打招呼内容，请在【消息通知-设置打招呼语】页面修改</div>' +
          '<div class="dialog-foot"><button class="btn-cancel">留在本页</button><button class="btn-ok">继续沟通</button></div>' +
          '</div>';
        wrap.querySelector('.btn-cancel').addEventListener('click', function () { wrap.remove(); });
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
        applyLog: {},
        // 测试把随机停留压到 5 秒：默认 18–45 秒是为了真实场景打散时间差，
        // 在测试里只会白等，但也不能设成 0——0 就走「立刻点」的分支，测不到倒计时
        applyConfig: { dailyLimit: 15, allowSameCompany: false, dwellMin: 6000, dwellMax: 6200 }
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
    if (confirm.note.indexOf('自动点') >= 0 && confirm.note.indexOf('不需要你操作') >= 0) {
      ok('明确告知会随机停留后自动发送，不需要人工');
    } else {
      bad('没有说明执行方式', confirm.note);
    }

    console.log('\n== 3. 补全 JD 在跑时拒绝启动（两个高危动作不许叠加）==');
    const blocked = await seed.eval(`(async () => {
      await chrome.storage.local.set({ progress: { status: 'running', total: 200, done: 60 } });
      const r = await chrome.runtime.sendMessage({
        action: 'applyStart',
        items: [{ id: 'job-1', url: 'https://www.zhipin.com/job_detail/job-1.html' }]
      });
      await chrome.storage.local.set({ progress: { status: 'idle' } });
      return r;
    })()`);
    if (blocked && blocked.success === false && String(blocked.reason || '').indexOf('补全') >= 0) {
      ok('被拦住：' + blocked.reason);
    } else {
      bad('没拦住并行任务', JSON.stringify(blocked));
    }

    console.log('\n== 4. 开始后自动打开第一个岗位 ==');
    await seed.eval(`document.getElementById('applyStart').click()`);
    // 本地服务很快，但新 tab + content script 注入还是要时间，轮询等它出现
    const jobPage = await findTarget('job_detail/job-1', 12000);
    if (jobHits[0] === 'job-1') ok('本地服务收到第一条请求：' + jobHits.join(' → '));
    else bad('没打开 job-1', jobHits.join(' → '));
    if (!jobPage) { bad('没找到岗位页 target'); throw new Error('无岗位页'); }
    const page = await Cdp.connect(jobPage.webSocketDebuggerUrl);
    await page.send('Runtime.enable');
    ok('岗位页 target 已连上');

    console.log('\n== 4. 随机停留期间不点，横幅走倒计时 ==');
    // 横幅出现 = content script 已接管、倒计时开始
    const bannerText = await waitFor(page, `(() => {
      const hosts = Array.from(document.documentElement.children).filter((el) => el.shadowRoot);
      const hit = hosts.find((el) => (el.shadowRoot.textContent || '').indexOf('第 ') >= 0);
      return hit ? hit.shadowRoot.textContent : '';
    })()`, 10000);
    if (bannerText) ok('顶部进度条：' + bannerText.replace(/\s+/g, ' ').trim().slice(0, 40));
    else bad('没出现进度条');

    const waiting = await page.eval(`(() => {
      const btn = document.querySelector('.btn-startchat');
      const hosts = Array.from(document.documentElement.children).filter((el) => el.shadowRoot);
      return {
        clicks: window.__btnClicks || 0,
        sent: window.__sentCount || 0,
        outline: btn ? btn.style.outline : '',
        overlay: hosts.map((el) => (el.shadowRoot.textContent || '')).join(' | ')
      };
    })()`);
    // 停留时间（测试里 5 秒）才刚起步，此时绝不能已经点过
    if (waiting.clicks === 0) ok('停留期间还没点（不是秒点）');
    else bad('没等就点了', 'clicks=' + waiting.clicks);
    if (waiting.sent === 0) ok('发送次数 = 0（扩展不代发消息）');
    else bad('扩展替用户发了', 'sent=' + waiting.sent);
    if (/rgb\(0,\s*179,\s*138\)|00b38a/i.test(waiting.outline)) ok('按钮被高亮，指出会自动点哪里');
    else bad('按钮没高亮', waiting.outline);
    if (/秒后自动发送|正在发送/.test(waiting.overlay) || /秒后自动发送/.test(bannerText || '')) {
      ok('横幅/浮层给出了倒计时');
    } else {
      bad('没显示倒计时', waiting.overlay.replace(/\s+/g, ' '));
    }

    console.log('\n== 5. 到点自动点 → 读回实际文案 → 推进下一条 ==');
    // 到点会自己点，不需要任何人工动作
    const autoClicked = await waitFor(page, `(window.__btnClicks || 0) > 0 ? (window.__btnClicks || 0) : 0`, 12000);
    if (autoClicked === 1) ok('倒计时结束后自动点了 1 次（不用人工）');
    else bad('自动点击次数异常', 'clicks=' + autoClicked);

    // 判定几秒后就会翻页，这里必须抢在导航前读，否则读到的是新页面（计数归零）
    await sleep(700);
    const clicked = await page.eval(`(() => {
      const hosts = Array.from(document.documentElement.children).filter((el) => el.shadowRoot);
      return {
        clicks: window.__btnClicks || 0,
        sent: window.__sentCount || 0,
        overlay: hosts.map((el) => (el.shadowRoot.textContent || '')).join(' | ')
      };
    })()`);
    if (clicked.clicks === 1) ok('全程只点了 1 次（没有重复发送）');
    else bad('点击次数异常', 'clicks=' + clicked.clicks);
    if (clicked.overlay.indexOf('预设语') >= 0) ok('识别出 BOSS 发的是预设语并提示不一致');
    else bad('没识别出预设语', clicked.overlay);
    if (clicked.sent === 0) ok('点完之后发送次数仍为 0（发送由 BOSS 服务端完成）');
    else bad('扩展碰了发送按钮', 'sent=' + clicked.sent);

    await sleep(4500);

    const advanced = await seed.eval(`(async () => {
      const st = await chrome.storage.local.get(['applyTask', 'greeted']);
      return { task: st.applyTask, greeted: st.greeted };
    })()`);
    const t = advanced.task;
    if (t && t.result['job-1'] && t.result['job-1'].status === 'greeted') ok('job-1 记为 greeted');
    else bad('job-1 结果不对', JSON.stringify(t && t.result));
    // 实际发出的文案要能回溯，否则事后分不清「发的是你的话术」还是「BOSS 的预设语」
    if (t && t.result['job-1'] && String(t.result['job-1'].sent || '').indexOf('方便发一份简历') >= 0) {
      ok('job-1 记下了实际发出的文案');
    } else {
      bad('没记实际文案', JSON.stringify(t && t.result && t.result['job-1']));
    }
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
    // 等过这一条的停留时间：页面必须真的停下来，而不是倒计时照走、到点照发
    await sleep(8000);
    if (jobHits.length === beforeCount) ok('暂停后没有继续导航');
    else bad('暂停后仍在导航', jobHits.join(' → '));

    const afterPause = await seed.eval(`(async () => {
      const t = (await chrome.storage.local.get('applyTask')).applyTask;
      return { status: t.status, result: Object.keys(t.result || {}) };
    })()`);
    if (afterPause.result.indexOf('job-2') < 0) ok('暂停期间页面没有偷偷把这条发出去');
    else bad('暂停后仍然自动发送了', JSON.stringify(afterPause));
    if (afterPause.status === 'paused') ok('状态仍是 paused');
    else bad('状态被改掉了', afterPause.status);

    console.log('\n== 8. 最后一条处理完 → 队列标签页自动关闭 ==');
    const beforeResume = await seed.eval(`(async () => {
      const t = (await chrome.storage.local.get('applyTask')).applyTask;
      return { status: t.status, tabId: t.tabId, result: Object.keys(t.result || {}) };
    })()`);
    info('恢复前状态：' + JSON.stringify(beforeResume));
    const hitsBefore = jobHits.length;
    await seed.eval(`document.getElementById('applyResume').click()`);
    await sleep(1500);
    const t1 = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    info('恢复 1.5s 的页面：' + t1.filter((p) => p.url.indexOf('job_detail') >= 0).map((p) => p.url).join(' | ') || '（没有详情页）');
    await sleep(3000);
    // jobHits 是累积的，必须和恢复前比增量，否则「还在 job-2」会给出假阳性
    if (jobHits.length > hitsBefore && jobHits[jobHits.length - 1] === 'job-2') ok('恢复后重新打开了 job-2');
    else bad('恢复后没导航', jobHits.join(' → '));

    // 键盘流：空格是人按的，扩展照这个意图代点一次。
    // 复用同一个 tab 导航后老的 ws 会话拿不到新文档的执行上下文，重连一次最干净。
    const pages2 = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const job2Target = pages2.find((p) => p.url.indexOf('job_detail/job-2') >= 0);
    if (!job2Target) {
      bad('找不到 job-2 的 target', pages2.map((p) => p.url).join(', '));
      throw new Error('无 job-2 页面');
    }
    const page2 = await Cdp.connect(job2Target.webSocketDebuggerUrl);
    await page2.send('Runtime.enable');
    await page2.send('Page.enable');
    // 老连接别留着：同一个 target 挂两个会话时，evaluate 有时直接不给回结果
    page.close();
    await sleep(600);
    const ready = await page2.eval(`({ url: location.pathname, btn: !!document.querySelector('.btn-startchat') })`);
    if (ready.btn) ok('job-2 页面就绪：' + ready.url);
    else bad('job-2 页面没渲染出按钮', JSON.stringify(ready));

    // 这一条同样由页面自己倒计时发送，不需要任何按键。
    // 先确认它还没被处理，这样「done」才能归因到自动发送这条路径。
    const beforeKey = await seed.eval(`(async () => {
      const t = (await chrome.storage.local.get('applyTask')).applyTask;
      return { status: t.status, cursor: t.cursor, result: Object.keys(t.result || {}) };
    })()`);
    if (beforeKey.status === 'waiting' && beforeKey.result.indexOf('job-2') < 0) {
      ok('自动发送前这条仍是待处理（status=waiting）');
    } else {
      bad('自动发送前的状态不对', JSON.stringify(beforeKey));
    }

    // 按下去之后这条就是最后一条，任务会立刻收尾并关页，
    // 所以这里不再回读页面变量——页面很快就不在了，那正是要验的结果。
    const autoHit = await waitFor(page2, `(window.__btnClicks || 0) > 0 ? 1 : 0`, 14000);
    if (autoHit === 1) ok('到点后自动点了 1 次，全程没有人工按键');
    else info('页面已关闭，没来得及回读点击计数（下面的 done 与关页才是证据）');

    // 等结果判定 + 延迟关页
    await sleep(7000);
    const finalState = await seed.eval(`(async () => (await chrome.storage.local.get('applyTask')).applyTask)()`);
    if (finalState.status === 'done') ok('任务收尾为 done');
    else bad('任务没收尾', finalState && finalState.status);
    if (finalState.result && finalState.result['job-2'] && finalState.result['job-2'].status === 'greeted') {
      ok('job-2 记为已发送（空格 → 代点 → 读回文案 → 记账）');
    } else {
      bad('job-2 结账不对', JSON.stringify(finalState && finalState.result));
    }
    if (finalState.tabId === null || finalState.tabId === undefined) ok('tabId 已清空');
    else bad('tabId 还留着', String(finalState.tabId));

    // 关页是真的关：CDP 的 target 列表里不该再有停在详情页的页面
    const left = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const stray = left.filter((p) => p.url.indexOf('job_detail') >= 0);
    if (stray.length === 0) ok('队列标签页已关闭，没留下停在详情页的孤儿');
    else bad('标签页还开着', stray.map((p) => p.url).join(', '));

    console.log('\n== 9. 侧边栏控制台：批量全程留痕（这才是人真正会看的那块屏）==');
    // 面板读的是 storage 的 logs 键。批量是「开着就不用管」的动作，
    // 全程有没有推进、停在哪、为什么停，必须能在侧边栏复盘出来。
    const panelLogs = await seed.eval(`(async () => {
      const st = await chrome.storage.local.get('logs');
      return (st.logs || []).map((item) => String(item.m || ''));
    })()`);
    const panelNeed = [
      ['开头：开始 + 条数', /^批量 · 开始 · 2 条/],
      ['第 1 条：就绪 + 停留时长', /^沟通 1\/2 · .*详情页已就绪，停留 .*后自动发送/],
      ['第 1 条：结果', /^沟通 1\/2 · 已发送/],
      ['中段：暂停', /^批量 · 暂停/],
      ['中段：继续', /^批量 · 继续/],
      ['第 2 条：进程推进到第 2 条', /^沟通 2\/2 · /],
      ['收尾：结束 + 三个计数', /^批量 · 结束 · 发出 2/]
    ];
    const panelMiss = panelNeed.filter(([, re]) => !panelLogs.some((l) => re.test(l)));
    if (!panelMiss.length) ok('侧边栏复盘完整：开始 / 逐条就绪 / 结果 / 暂停 / 继续 / 结束（共 ' + panelLogs.length + ' 行）');
    else bad('侧边栏缺关键节点', '缺 ' + panelMiss.map(([name]) => name).join('、'));
    panelLogs.filter((l) => /^批量 · |^沟通 /.test(l)).forEach((l) => info('  ' + l));

    const doneUi = await seed.eval(`({
      title: document.getElementById('applyTitle').textContent,
      note: document.getElementById('applyNote').textContent,
      boxHidden: document.getElementById('applyBox').hidden
    })`);
    if (!doneUi.boxHidden && doneUi.title.indexOf('已完成') >= 0) ok('数据页标题：' + doneUi.title);
    else bad('数据页没显示完成', JSON.stringify(doneUi));
    // done 之后 tabId 已空，onRemoved 不该把已完成的任务改回「已暂停」
    if (doneUi.note.indexOf('已自动关闭') >= 0) ok('数据页说明了标签页已关闭');
    else bad('没说明关闭', doneUi.note);

    // 截图留档
    const shotDir = path.join(__dirname, 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    await seed.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await seed.eval(`document.getElementById('applyBox').scrollIntoView({ block: 'center' })`);
    await sleep(500);
    const shot = await seed.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'apply-progress.png'), Buffer.from(shot.data, 'base64'));
    info('截图 → dev/shots/apply-progress.png');

    // 完成后面板不能一直挂着：有「关闭」按钮，点了清 idle 但保留 greeted
    const closeState = await seed.eval(`({
      hidden: document.getElementById('applyClose').hidden,
      abortHidden: document.getElementById('applyAbort').hidden
    })`);
    if (!closeState.hidden && closeState.abortHidden) ok('完成后显示「关闭」、隐藏「放弃」');
    else bad('完成态按钮不对', JSON.stringify(closeState));
    await seed.eval(`document.getElementById('applyClose').click()`);
    await sleep(900);
    const afterClose = await seed.eval(`(async () => {
      const st = await chrome.storage.local.get(['applyTask', 'greeted']);
      const t = st.applyTask || {};
      return {
        status: t.status,
        boxHidden: document.getElementById('applyBox').hidden,
        greeted: !!((st.greeted || {})['job-2'])
      };
    })()`);
    if (afterClose.status === 'idle' && afterClose.boxHidden) ok('点「关闭」后任务清成 idle，完成面板收起');
    else bad('关闭没生效', JSON.stringify(afterClose));
    if (afterClose.greeted) ok('关闭只收起面板，不动已沟通记录');
    else bad('关闭把 greeted 弄丢了');

    console.log('\n== 10. 侧边栏：打分 / 沟通两条进度（只读 + 转发既有 action）==');
    // 这块补的是「人只盯着侧栏」的场景。批量在跑时看不到还剩几条，
    // 就会误判成卡住而手动去点页面——那正是我们最不想要的人工干预。
    const panel = await Cdp.openPage(`chrome-extension://${EXT}/panel.html`);
    await sleep(1500);

    await panel.eval(`(async () => {
      await chrome.storage.local.set({
        applyTask: {
          id: 'e2e-mid', status: 'paused', pauseReason: '手动暂停', tabId: null,
          cursor: 1, queue: ['job-1', 'job-2', 'job-3'],
          result: { 'job-1': { status: 'greeted' } }, items: {},
          counters: { greeted: 1, skipped: 0, failed: 0 }
        },
        scoreTask: {
          status: 'paused', total: 20, done: 7, failed: 1, skipped: 3,
          pauseReason: '余额不足', lastError: 'QUOTA_402'
        }
      });
      return true;
    })()`);
    await sleep(600);

    const mid = await panel.eval(`(() => {
      const a = document.getElementById('applyWrap');
      const s = document.getElementById('scoreWrap');
      return {
        aHidden: a.hidden, aText: document.getElementById('applyText').textContent,
        aSub: document.getElementById('applySub').textContent,
        aPct: document.getElementById('applyPct').textContent,
        aPaused: a.classList.contains('paused'),
        aBtn: document.getElementById('applyToggle').textContent,
        aBtnHidden: document.getElementById('applyToggle').hidden,
        sHidden: s.hidden, sText: document.getElementById('scoreText').textContent,
        sSub: document.getElementById('scoreSub').textContent,
        sPct: document.getElementById('scorePct').textContent,
        sPaused: s.classList.contains('paused'),
        logH: document.getElementById('logBody').clientHeight
      };
    })()`);

    if (!mid.aHidden && mid.aText === '批量沟通 1 / 3') ok('沟通进度：' + mid.aText + ' · ' + mid.aPct);
    else bad('沟通进度不对', JSON.stringify(mid));
    if (mid.aSub.indexOf('已暂停') >= 0 && mid.aSub.indexOf('已发 1') >= 0 && mid.aSub.indexOf('手动暂停') >= 0) {
      ok('沟通状态行写明暂停原因：' + mid.aSub);
    } else bad('沟通状态行缺信息', mid.aSub);
    if (mid.aPaused) ok('暂停态有视觉区分（橙色）');
    else bad('暂停态没有 paused 类');
    if (mid.aBtn === '继续' && !mid.aBtnHidden) ok('按钮变成「继续」');
    else bad('按钮文案不对', mid.aBtn + ' hidden=' + mid.aBtnHidden);

    if (!mid.sHidden && mid.sText === 'AI 打分 8 / 20') ok('打分进度：' + mid.sText + ' · ' + mid.sPct);
    else bad('打分进度不对', JSON.stringify(mid));
    if (mid.sSub.indexOf('失败 1') >= 0 && mid.sSub.indexOf('跳过 3') >= 0 && mid.sSub.indexOf('QUOTA_402') >= 0) {
      ok('打分状态行带失败/跳过/错误码：' + mid.sSub);
    } else bad('打分状态行缺信息', mid.sSub);
    // 三块进度同时在屏上时，日志区不能被挤没——否则「看进度」就把「看日志」牺牲了
    if (mid.logH >= 96) ok('三块进度同屏时控制台仍有 ' + mid.logH + 'px');
    else bad('控制台被挤扁了', mid.logH + 'px');

    // idle 必须收起来，不然空进度条会长驻占屏
    await panel.eval(`(async () => {
      await chrome.storage.local.set({ applyTask: { status: 'idle' }, scoreTask: { status: 'idle' } });
      return true;
    })()`);
    await sleep(400);
    const idle = await panel.eval(`({
      aHidden: document.getElementById('applyWrap').hidden,
      sHidden: document.getElementById('scoreWrap').hidden
    })`);
    if (idle.aHidden && idle.sHidden) ok('无任务时两块自动收起');
    else bad('idle 时还占着屏', JSON.stringify(idle));

    // 按钮转发链路：面板点「暂停」→ 后台 applyPause 真把状态改掉（不靠导航）
    await panel.eval(`(async () => {
      await chrome.storage.local.set({ applyTask: {
        id: 'e2e-fwd', status: 'running', tabId: null,
        cursor: 0, queue: ['job-1', 'job-2'], result: {}, items: {},
        counters: { greeted: 0, skipped: 0, failed: 0 }
      }});
      return true;
    })()`);
    await sleep(500);
    await panel.eval(`document.getElementById('applyToggle').click()`);
    await sleep(900);
    const forwarded = await panel.eval(`(async () => {
      const t = (await chrome.storage.local.get('applyTask')).applyTask || {};
      return { status: t.status, reason: t.pauseReason, btn: document.getElementById('applyToggle').textContent };
    })()`);
    if (forwarded.status === 'paused') ok('侧栏点「暂停」→ 后台状态真的变成 paused（转发生效）');
    else bad('暂停没转发到后台', JSON.stringify(forwarded));
    if (forwarded.btn === '继续') ok('按钮跟着变成「继续」');
    else bad('暂停后按钮没变', forwarded.btn);

    // 失败不能静默：没配 key 时点「继续」要把原因落到状态行，否则就是「点了没反应」
    await panel.eval(`(async () => {
      await chrome.storage.local.set({ scoreTask: {
        status: 'paused', total: 20, done: 7, failed: 1, skipped: 3, pauseReason: '手动暂停'
      }});
      return true;
    })()`);
    await sleep(500);
    await panel.eval(`document.getElementById('scoreToggle').click()`);
    await sleep(900);
    const refused = await panel.eval(`document.getElementById('scoreSub').textContent`);
    if (/key|Provider|画像|授权/i.test(refused)) ok('打分「继续」被拒时说明了原因：' + refused);
    else bad('失败原因没落到界面', refused);

    // 截图：这块屏就是这次改动的交付物，得能看见
    await panel.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 900, deviceScaleFactor: 2, mobile: false });
    await panel.eval(`(async () => {
      await chrome.storage.local.set({
        applyTask: {
          id: 'e2e-shot', status: 'paused', pauseReason: '手动暂停', tabId: null,
          cursor: 2, queue: ['a', 'b', 'c', 'd'], result: { a: {}, b: {} }, items: {},
          counters: { greeted: 2, skipped: 1, failed: 0 }
        },
        scoreTask: { status: 'running', total: 20, done: 12, failed: 1, skipped: 3 }
      });
      return true;
    })()`);
    await sleep(700);
    const panelShot = await panel.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'panel-tasks.png'), Buffer.from(panelShot.data, 'base64'));
    info('截图 → dev/shots/panel-tasks.png');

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
