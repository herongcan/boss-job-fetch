#!/usr/bin/env node
/**
 * dev/e2e-intro-fetch.js — 公司简介「静默两跳」的端到端验证
 *
 * 这条链路的核心承诺是三条，都只能用真浏览器证明：
 *   1. 按 jobId 取数：当前页是哪一条根本不重要（这里故意停在「别的岗位」上）；
 *   2. 两跳真的发生：详情页 HTML → 侧栏 /gongsi/ 链接 → 公司主页 HTML；
 *   3. 副作用为零：不新开标签页、storage 一个字节都不变。
 * 另外验风控分支（fetch 拿到挑战页 → 屏外 iframe 跑挑战脚本 → 拿到详情页）。
 *
 * 跑法：node dev/e2e-intro-fetch.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9427;

const JOB_ID = 'introJob1';      // 正常岗位：详情页有 /gongsi/ 链接
const SEC_ID = 'introSec1';      // 第一跳被风控：fetch 拿挑战页，iframe 兜底
const NOHOME_ID = 'introNoHome1'; // 详情页没有公司主页入口
const EMPTY_ID = 'introEmpty1';  // 公司主页没有介绍段落
const OTHER_ID = 'otherJob1';    // 当前页停在这条上，和上面几条都不是同一条
const TILDE_ID = 'introTilde1';  // 主页链接带 BOSS 加密串里的 ~ =
const BRAND_ID = 'introBrand1';  // 侧栏没链接，只有内嵌的 encryptBrandId
const BRAND_ENC = 'BR~abc=1';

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

// ---------------- 伪造页面 ----------------

const head = (title) => `<html><head><meta charset="utf-8"><title>${title}</title></head><body>`;

// 职位详情页：只放 JD + 公司档案，长介绍不在这里（这是 BOSS 的真实长相）
const detailPage = (opts) => head('Java 后端开发工程师 - BOSS直聘') + `
  <div class="job-banner"><h1 class="name">Java 后端开发工程师</h1><span class="salary">30-45K</span></div>
  <div class="job-sec"><h3>职位描述</h3>
    <div class="job-sec-text">负责核心交易系统的设计与开发，参与需求评审与架构演进。要求熟悉 Java、Spring Boot、MySQL 与消息中间件，有高并发经验者优先。</div>
  </div>
  <div class="sider-company">
    <div class="company-info">
      <h3 class="company-name">测试科技有限公司</h3>
      <p>行业：互联网</p><p>规模：1000-9999人</p><p>融资阶段：已上市</p>
      ${opts.homeHref ? `<a href="${opts.homeHref}">查看公司主页</a>` : ''}
    </div>
  </div>
  <div class="job-list"><a href="/job_detail/${OTHER_ID}.html">其它岗位</a></div>
  ${opts.brandId ? `<script>window.__INITIAL_STATE__ = {"brand":{"encryptBrandId":${JSON.stringify(opts.brandId)},"brandName":"测试科技有限公司"}};</script>` : ''}
</body></html>`;

// 公司主页：档案行 + 「公司介绍」标题 + 正文（档案行和标题同容器，最容易混进正文）
const homePage = (intro) => head('测试科技有限公司 - BOSS直聘') + `
  <div class="company-info-box">
    <h1 class="company-name">测试科技有限公司</h1>
    <div class="company-info-item">行业：互联网</div>
    <div class="company-info-item">规模：1000-9999人</div>
    <div class="company-info-item">融资阶段：已上市</div>
    ${intro ? `<h3 class="company-intro-title">公司介绍</h3>
    <div class="company-intro-content">${intro}</div>` : ''}
  </div>
</body></html>`;

const INTRO_TEXT = '测试科技成立于 2012 年，主营企业级 SaaS 与数据服务，客户覆盖零售、制造与金融三个行业。'
  + '公司目前有一千二百名员工，研发人员占比六成，在深圳、北京、上海设有研发中心。'
  + '过去三年营收保持年均 35% 的增长，已连续两年实现盈利，正在扩充后端与算法团队。';

// BOSS 的 JS 挑战页：标题「请稍候」+ SecurityJsHelper，脚本算完就跳回目标页
const challengePage = (target) => head('请稍候') + `
  <div id="root">正在验证你的浏览器环境…</div>
  <script>window.SecurityJsHelper = { v: 1 };
    setTimeout(function () { location.href = '${target}'; }, 200);</script>
</body></html>`;

(() => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-intro-fetch-' + Date.now());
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

    // 第一次访问某条详情页给挑战页（模拟 fetch 被风控），之后才给真页面
    const seen = {};
    const hits = { detail: 0, home: 0, secDetail: 0 };

    const zhipin = await Cdp.openPage('about:blank');
    zhipin.on('Fetch.requestPaused', async (p) => {
      const url = p.request.url;
      const pn = (() => { try { return new URL(url).pathname; } catch (e) { return url; } })();
      const fulfill = (body, code) => zhipin.send('Fetch.fulfillRequest', {
        requestId: p.requestId,
        responseCode: code || 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(body).toString('base64')
      }).catch(() => {});

      try {
        if (pn === `/job_detail/${JOB_ID}.html`) {
          hits.detail++;
          return await fulfill(detailPage({ homeHref: '/gongsi/co1.html?ka=search-list' }));
        }
        if (pn === `/job_detail/${NOHOME_ID}.html`) {
          hits.detail++;
          return await fulfill(detailPage({}));
        }
        if (pn === `/job_detail/${EMPTY_ID}.html`) {
          hits.detail++;
          return await fulfill(detailPage({ homeHref: '/gongsi/co2.html' }));
        }
        if (pn === `/job_detail/${TILDE_ID}.html`) {
          hits.detail++;
          return await fulfill(detailPage({ homeHref: '/gongsi/co3~abc=1.html?ka=job' }));
        }
        if (pn === `/job_detail/${BRAND_ID}.html`) {
          hits.detail++;
          return await fulfill(detailPage({ brandId: BRAND_ENC }));
        }
        if (pn === `/job_detail/${SEC_ID}.html`) {
          hits.secDetail++;
          if (!seen[SEC_ID]) {
            seen[SEC_ID] = true;
            return await fulfill(challengePage(`/job_detail/${SEC_ID}.html`));
          }
          return await fulfill(detailPage({ homeHref: '/gongsi/co1.html' }));
        }
        if (pn === '/gongsi/co1.html') {
          hits.home++;
          return await fulfill(homePage(INTRO_TEXT));
        }
        if (pn === '/gongsi/co2.html') {
          hits.home++;
          return await fulfill(homePage(''));
        }
        if (pn.indexOf('/job_detail/') === 0) {
          return await fulfill(detailPage({ homeHref: '/gongsi/co1.html' }));
        }
        if (pn.indexOf('/gongsi/') === 0) {
          return await fulfill(homePage(INTRO_TEXT));
        }
        // 列表页 / 其它资源
        return await fulfill(head('BOSS直聘') + '<div class="job-list">列表</div></body></html>');
      } catch (e) { /* ignore */ }
    });

    await zhipin.send('Fetch.enable', { patterns: [{ urlPattern: 'https://www.zhipin.com/*', requestStage: 'Request' }] });
    // 故意停在「别的岗位」上：证明取数不看当前页
    await zhipin.send('Page.navigate', { url: `https://www.zhipin.com/job_detail/${OTHER_ID}.html` });
    await sleep(2200);
    info('当前页停在 ' + OTHER_ID + '（与所有待测岗位都不同）');

    const driver = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    const tabId = await driver.eval(`(async () => {
      const tabs = await chrome.tabs.query({ url: 'https://www.zhipin.com/*' });
      return tabs.length ? tabs[0].id : null;
    })()`);
    if (tabId == null) { bad('没找到 BOSS 标签页，后续无法测'); }
    else ok('找到 BOSS 标签页 id=' + tabId);

    const ask = (jobId) => driver.eval(`new Promise((resolve) => {
      chrome.tabs.sendMessage(${tabId}, { action: 'introFetch', jobId: ${JSON.stringify(jobId)} }, (r) => resolve(r || { none: true }));
    })`);

    // ---- 0. 先把「副作用」的基线拍下来 ----
    const pagesBefore = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).filter((t) => t.type === 'page').length;
    const storageBefore = await driver.eval(`(async () => {
      const all = await chrome.storage.local.get(null);
      return JSON.stringify(all || {});
    })()`);

    console.log('\n== 1. 两跳：详情页 → 公司主页 ==');
    const hitsBefore = Object.assign({}, hits);
    const r1 = await ask(JOB_ID);
    if (r1 && r1.ok) ok('ok = true');
    else bad('没取到', JSON.stringify(r1));
    if (r1.from === 'home') ok("from = 'home'（用的是公司主页正文）");
    else bad('来源不对', r1.from);
    if (r1.intro && r1.intro.indexOf('测试科技成立于 2012 年') === 0) ok('正文从段落开头：' + r1.intro.slice(0, 24) + '…');
    else bad('正文开头不对', (r1.intro || '').slice(0, 40));
    if (r1.intro && r1.intro.indexOf('公司介绍') === -1) ok('正文里没有残留「公司介绍」标题');
    else bad('标题混进正文');
    if (r1.intro && r1.intro.indexOf('行业：') === -1 && r1.intro.indexOf('规模：') === -1) ok('档案行没混进正文');
    else bad('档案行混进正文', (r1.intro || '').slice(0, 60));
    if (r1.company === '测试科技有限公司') ok('公司名：' + r1.company);
    else bad('公司名不对', r1.company);
    if (r1.homeUrl === 'https://www.zhipin.com/gongsi/co1.html') ok('主页链接去掉了跟踪参数：' + r1.homeUrl);
    else bad('主页链接不对', r1.homeUrl);
    if (hits.detail > hitsBefore.detail && hits.home > hitsBefore.home) ok('两次请求都发出去了（详情 ' + (hits.detail - hitsBefore.detail) + ' 次 / 主页 ' + (hits.home - hitsBefore.home) + ' 次）');
    else bad('没有两跳', JSON.stringify({ detail: hits.detail - hitsBefore.detail, home: hits.home - hitsBefore.home }));
    if (r1.ms > 0 && r1.ms < 8000) ok('耗时 ' + (r1.ms / 1000).toFixed(2) + 's');
    else bad('耗时异常', r1.ms);

    console.log('\n== 2. 风控：fetch 拿挑战页 → 屏外 iframe 兜底 ==');
    const secBefore = { d: hits.detail, s: hits.secDetail };
    const r2 = await ask(SEC_ID);
    if (r2 && r2.ok) ok('被拦之后仍然取到了正文');
    else bad('兜底失败', JSON.stringify(r2));
    if (r2.viaIframe === true) ok('viaIframe = true（走的是真实导航，挑战脚本执行过）');
    else bad('没走 iframe', r2.viaIframe);
    if (hits.secDetail - secBefore.s >= 2) ok('同一地址请求了 ' + (hits.secDetail - secBefore.s) + ' 次（第一次挑战页、第二次真页面）');
    else bad('挑战页没生效', hits.secDetail - secBefore.s);
    if (r2.intro && r2.intro.indexOf('测试科技成立于') === 0) ok('兜底拿到的还是同一段正文');
    else bad('兜底正文不对', (r2.intro || '').slice(0, 30));

    console.log('\n== 3. 详情页没有主页入口：报 no-home，不要瞎编 ==');
    const r3 = await ask(NOHOME_ID);
    if (r3.ok === false && r3.reason === 'no-home') ok('reason = no-home');
    else bad('失败原因不对', JSON.stringify(r3));
    if (!r3.intro) ok('没有硬凑一段出来');
    else bad('居然有正文', r3.intro);

    console.log('\n== 3b. 真机 no-home 的两条退路：加密串链接 / encryptBrandId 拼主页 ==');
    // 3b.1 BOSS 的加密 id 带 ~ =，旧正则只放行 [A-Za-z0-9_-]，链接会被直接拒掉
    const rt = await ask(TILDE_ID);
    if (rt && rt.ok && rt.from === 'home') ok('链接带 ~ = 也能取到公司主页正文');
    else bad('加密串链接没走通', JSON.stringify(rt));
    if (rt.homeUrl === 'https://www.zhipin.com/gongsi/co3~abc=1.html') ok('主页地址保留加密串字符：' + rt.homeUrl);
    else bad('主页地址被改坏', rt.homeUrl);

    // 3b.2 侧栏连链接都没有时，用页面里内嵌的 encryptBrandId 拼主页地址
    const rb = await ask(BRAND_ID);
    if (rb && rb.ok && rb.from === 'home') ok('没有 /gongsi/ 链接时用 encryptBrandId 拼主页取到正文');
    else bad('encryptBrandId 退路失败', JSON.stringify(rb));
    if (rb.homeUrl === 'https://www.zhipin.com/gongsi/' + BRAND_ENC + '.html') ok('拼出的主页地址正确：' + rb.homeUrl);
    else bad('拼出的地址不对', rb.homeUrl);
    if (rb.homeVia === 'brand') ok('homeVia = brand（标明来源是拼出来的）');
    else bad('没标 homeVia', rb.homeVia);

    // 3b.3 两条退路都没有时仍然老实报 no-home，并带回诊断信息
    const r3n = await ask(NOHOME_ID);
    if (r3n.detail && /links=0/.test(r3n.detail)) ok('no-home 时带回诊断：' + r3n.detail);
    else bad('no-home 没有诊断信息', JSON.stringify(r3n));

    console.log('\n== 4. 公司主页没有介绍段落：报 empty ==');
    const r4 = await ask(EMPTY_ID);
    if (r4.ok === false && r4.reason === 'empty') ok('reason = empty');
    else bad('失败原因不对', JSON.stringify(r4));
    if (r4.homeUrl) ok('仍然把主页链接带回来了（便于人工核实）：' + r4.homeUrl);
    else bad('主页链接丢了');

    console.log('\n== 5. 非法 jobId 不发出请求 ==');
    const before = hits.detail;
    const r5 = await ask('<img src=x onerror=alert(1)>');
    if (r5.ok === false && r5.reason === 'bad-id') ok('reason = bad-id');
    else bad('没挡住', JSON.stringify(r5));
    if (hits.detail === before) ok('一个请求都没发出去');
    else bad('居然发了请求', hits.detail - before);

    console.log('\n== 6. 副作用为零：不开标签页、不写 storage ==');
    const pagesAfter = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).filter((t) => t.type === 'page').length;
    if (pagesAfter === pagesBefore) ok('标签页数量没变（' + pagesAfter + ' 个）');
    else bad('多开了标签页', pagesBefore + ' → ' + pagesAfter);
    const storageAfter = await driver.eval(`(async () => {
      const all = await chrome.storage.local.get(null);
      return JSON.stringify(all || {});
    })()`);
    if (storageAfter === storageBefore) ok('storage 一个字节都没变');
    else bad('storage 被改了', storageBefore.slice(0, 80) + ' → ' + storageAfter.slice(0, 80));

    console.log('\n== 7. 面板：点「公司简介」直接出正文 ==');
    const panel = await Cdp.openPage(`chrome-extension://${EXT}/panel.html`);
    await sleep(1200);
    // 等价于在数据页点了一次「详情」
    await panel.eval(`chrome.storage.local.set({ detailJob: { job: {
      id: ${JSON.stringify(JOB_ID)}, title: 'Java 后端开发工程师', company: '测试科技有限公司',
      salary: '30-45K', salaryStatus: 'ok', location: '深圳·南山区', industry: '互联网', scale: '1000-9999人'
    } } })`);
    await sleep(600);
    const opened = await panel.eval(`(() => {
      document.getElementById('detailIntro').click();
      return { clicking: document.getElementById('detailIntro').textContent };
    })()`);
    if (/读取中/.test(opened.clicking)) ok('点下去立刻进「读取中」态');
    else bad('没有忙碌态', opened.clicking);
    await sleep(2600);
    const layer = await panel.eval(`({
      visible: !document.getElementById('introLayer').hidden,
      title: document.getElementById('introTitle').textContent,
      meta: document.getElementById('introMeta').textContent,
      body: document.getElementById('introBody').textContent,
      hasText: !!document.querySelector('#introBody .jd'),
      retryHidden: document.getElementById('introFetch').hidden,
      copyDisabled: document.getElementById('introCopy').disabled,
      note: document.querySelector('#introLayer .intro-note').textContent
    })`);
    if (layer.visible) ok('简介弹层打开了');
    else bad('弹层没打开');
    if (layer.title.indexOf('测试科技有限公司') >= 0) ok('标题带上公司名：' + layer.title);
    else bad('标题不对', layer.title);
    if (layer.body.indexOf('测试科技成立于 2012 年') >= 0) ok('弹层里是公司主页正文');
    else bad('弹层没有正文', layer.body.slice(0, 60));
    if (layer.hasText) ok('正文按段落排版（.jd）');
    else bad('正文没有排版容器');
    if (layer.meta.indexOf('公司主页') >= 0) ok('标注了来源：' + layer.meta.slice(0, 40));
    else bad('没标来源', layer.meta);
    if (layer.note.indexOf('不开标签页') >= 0) ok('弹层里写明取数方式：' + layer.note);
    else bad('没写清取数方式', layer.note);
    if (layer.retryHidden) ok('成功后不显示「重试」');
    else bad('成功后还挂着重试按钮');
    if (!layer.copyDisabled) ok('「复制正文」可用');
    else bad('复制按钮被禁用');

    const shotDir = path.join(__dirname, 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    await panel.send('Emulation.setDeviceMetricsOverride', { width: 460, height: 900, deviceScaleFactor: 2, mobile: false });
    await sleep(400);
    const shot = await panel.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'intro-silent.png'), Buffer.from(shot.data, 'base64'));
    info('弹层截图 → dev/shots/intro-silent.png');

    // 弹层里不落库：面板侧再看一眼
    const stillSame = await panel.eval(`(async () => {
      const all = await chrome.storage.local.get(null);
      const keys = Object.keys(all || {}).sort();
      return keys.join(',');
    })()`);
    if (stillSame.indexOf('intro') === -1) ok('storage 里没有出现简介相关键：' + stillSame);
    else bad('写了简介相关键', stillSame);

    console.log('\n== 8. 扩展更新后旧标签页无应答：文案、诊断码、自动补注入 ==');
    // 8.1 真机反馈的那条：reason=no-script 在映射表里缺文案时会落到「页面上没有可读的
    // 介绍段落」，完全误导。现在必须指向「刷新 BOSS 页面」，并把原因原样留在提示里
    const noScript = await panel.eval(`(() => {
      renderIntro({ ok: false, reason: 'no-script', detail: 'Could not establish connection. Receiving end does not exist.' });
      const code = document.querySelector('#introBody .intro-code');
      return { body: document.getElementById('introBody').textContent, code: code ? code.textContent : '' };
    })()`);
    if (noScript.body.indexOf('刷新') >= 0 && noScript.body.indexOf('介绍段落') === -1) ok('no-script 文案指向刷新 BOSS 页，不再说「没有可读段落」');
    else bad('no-script 文案不对', noScript.body.slice(0, 70));
    if (noScript.code.indexOf('no-script') >= 0) ok('诊断码留在提示末尾：' + noScript.code.slice(0, 60));
    else bad('没有诊断码', noScript.code);

    // 8.2 未知状态码也要能看懂，而不是退回笼统文案
    const httpBad = await panel.eval(`(() => {
      renderIntro({ ok: false, reason: 'http-502' });
      return document.getElementById('introBody').textContent;
    })()`);
    if (httpBad.indexOf('异常状态') >= 0 && httpBad.indexOf('502') >= 0) ok('http-502 翻成「BOSS 返回了异常状态（502）」');
    else bad('http- 状态文案不对', httpBad.slice(0, 70));

    // 8.3 补注入幂等：content.js 顶部有 __bjfContentLoaded 守卫，重复注入后取数仍正常
    const reInject = await driver.eval(`(async () => {
      const rep = await chrome.scripting.executeScript({ target: { tabId: ${tabId} }, files: ['company-intro.js', 'content.js'] });
      return Array.isArray(rep) ? rep.length : -1;
    })()`);
    if (reInject > 0) ok('executeScript 补注入成功');
    else bad('补注入失败', reInject);
    const rAfter = await ask(JOB_ID);
    if (rAfter && rAfter.ok && rAfter.from === 'home') ok('补注入后两跳取数仍然成功（监听没叠加、没坏）');
    else bad('补注入后取数失败', JSON.stringify(rAfter));

    // 8.4 安全验证 / 登录页也在 zhipin 域名下，但不能排在正常 BOSS 页前面被先问
    const gateTab = await driver.eval(`chrome.tabs.create({ url: 'https://www.zhipin.com/web/passport/zp/verify.html?callbackUrl=x', active: false }).then((t) => t.id)`);
    await sleep(700);
    const order = await panel.eval(`zhipinTabs().then((list) => list.map((t) => t.url))`);
    const isGateUrl = (u) => u.indexOf('verify.html') >= 0 || u.indexOf('_security_check=') >= 0;
    if (order.length >= 2 && isGateUrl(order[order.length - 1])) ok('安全验证页排在最后，正常 BOSS 页先问');
    else bad('验证页没排到最后', JSON.stringify(order));
    if (!isGateUrl(order[0]) && order[0].indexOf('job_detail') >= 0) ok('第一顺位仍是正常 BOSS 页');
    else bad('第一顺位不对', order[0]);
    await driver.eval(`chrome.tabs.remove(${gateTab})`);

    // 8.5 全链路：第一次 sendMessage 像旧标签页那样抛「无接收方」→ 自动补注入 → 重试成功
    const heal = await panel.eval(`(async () => {
      const origSend = chrome.tabs.sendMessage.bind(chrome.tabs);
      const origExec = chrome.scripting.executeScript.bind(chrome.scripting);
      let failOnce = true;
      let injects = 0;
      chrome.tabs.sendMessage = function (id, msg, cb) {
        if (msg && msg.action === 'introFetch' && failOnce) {
          failOnce = false;
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return origSend(id, msg, cb);
      };
      chrome.scripting.executeScript = function (opts) {
        injects++;
        return origExec(opts);
      };
      try {
        document.getElementById('detailIntro').click();
        const t0 = Date.now();
        while (Date.now() - t0 < 6000) {
          await new Promise((r) => setTimeout(r, 150));
          if (document.getElementById('introBody').textContent.indexOf('测试科技成立于') >= 0) break;
          if (!document.getElementById('introFetch').hidden && document.getElementById('introLayer').hidden === false
              && document.getElementById('introBody').textContent.indexOf('诊断') >= 0) break;
        }
        return {
          injects,
          body: document.getElementById('introBody').textContent,
          meta: document.getElementById('introMeta').textContent,
          retryHidden: document.getElementById('introFetch').hidden
        };
      } finally {
        chrome.tabs.sendMessage = origSend;
        chrome.scripting.executeScript = origExec;
      }
    })()`);
    if (heal.injects >= 1) ok('无应答后自动补注入 ' + heal.injects + ' 次，不用用户手动刷新');
    else bad('没有自动补注入', JSON.stringify(heal));
    if (heal.body.indexOf('测试科技成立于 2012 年') >= 0) ok('重试后拿到正文，整条链路自愈');
    else bad('自动补注入后仍失败', heal.body.slice(0, 80));
    if (heal.meta.indexOf('公司主页') >= 0 && heal.retryHidden) ok('自愈后来源/按钮状态与正常路径一致');
    else bad('自愈后 UI 不对', heal.meta + ' / retryHidden=' + heal.retryHidden);

    console.log('\n== 9. 切换详情：开着的公司简介跟着刷新，旧应答不覆盖新岗位 ==');
    // 弹层正停在 JOB（测试科技有限公司）上，切到另一条岗位应立刻换成新岗位的标题与结果
    const switched = await panel.eval(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      // 把 introFetch 的人为延迟 400ms，才看得到「正在读取」那个瞬间
      const origSend = chrome.tabs.sendMessage.bind(chrome.tabs);
      chrome.tabs.sendMessage = function (id, msg, cb) {
        if (msg && msg.action === 'introFetch') return setTimeout(() => origSend(id, msg, cb), 400);
        return origSend(id, msg, cb);
      };
      try {
        await chrome.storage.local.set({ detailJob: { job: {
          id: ${JSON.stringify(NOHOME_ID)}, title: '前端开发工程师', company: '另一家科技有限公司',
          salary: '20-30K', salaryStatus: 'ok', location: '深圳', industry: '互联网', scale: '20-99人'
        } } });
        await wait(150);
        const during = {
          title: document.getElementById('introTitle').textContent,
          visible: !document.getElementById('introLayer').hidden,
          loading: document.getElementById('introBody').textContent
        };
        const t0 = Date.now();
        while (Date.now() - t0 < 6000) {
          await wait(150);
          if (document.getElementById('introBody').textContent.indexOf('诊断') >= 0) break;
        }
        return {
          during,
          title: document.getElementById('introTitle').textContent,
          body: document.getElementById('introBody').textContent,
          visible: !document.getElementById('introLayer').hidden
        };
      } finally {
        chrome.tabs.sendMessage = origSend;
      }
    })()`);
    if (switched.visible) ok('切换详情时弹层保持打开');
    else bad('切换详情后弹层被关掉了');
    if (switched.title.indexOf('另一家科技有限公司') >= 0) ok('标题立刻换成新岗位公司名：' + switched.title);
    else bad('标题还停在旧公司', switched.title);
    if (switched.during.loading.indexOf('正在') >= 0) ok('切换瞬间进入「正在读取」状态，不是旧公司正文挂在那');
    else bad('切换时没有刷新态', switched.during.loading.slice(0, 50));
    if (switched.body.indexOf('测试科技成立于 2012 年') === -1) ok('旧岗位的公司正文已被清掉');
    else bad('还挂着旧岗位的正文');
    if (switched.body.indexOf('诊断') >= 0 && switched.body.indexOf('no-home') >= 0) ok('新岗位的结果按新 id 取回来了（no-home）');
    else bad('新岗位没重新请求', switched.body.slice(0, 60));

    // 旧请求晚到的保护：A 的慢应答在切到 B 之后才回来，不能把 B 的弹层盖回 A
    const stale = await panel.eval(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await chrome.storage.local.set({ detailJob: { job: {
        id: ${JSON.stringify(JOB_ID)}, title: 'Java 后端开发工程师', company: '测试科技有限公司',
        salary: '30-45K', salaryStatus: 'ok', location: '深圳', industry: '互联网', scale: '1000-9999人'
      } } });
      await wait(200);
      // 刚切过去（取数中）立刻又切到另一条，序列号应作废前一次请求
      await chrome.storage.local.set({ detailJob: { job: {
        id: ${JSON.stringify(EMPTY_ID)}, title: '测试工程师', company: '第三家公司',
        salary: '15-20K', salaryStatus: 'ok', location: '深圳', industry: '互联网', scale: '20-99人'
      } } });
      const t0 = Date.now();
      while (Date.now() - t0 < 7000) {
        await wait(150);
        if (document.getElementById('introBody').textContent.indexOf('诊断') >= 0) break;
      }
      // 再多等一会儿，看有没有晚到的旧应答把内容盖掉
      await wait(900);
      return {
        title: document.getElementById('introTitle').textContent,
        body: document.getElementById('introBody').textContent
      };
    })()`);
    if (stale.title.indexOf('第三家公司') >= 0) ok('连切两次后标题是最后一次的岗位：' + stale.title);
    else bad('标题被旧请求覆盖', stale.title);
    if (stale.body.indexOf('测试科技成立于 2012 年') === -1) ok('旧岗位晚到的正文没有覆盖新岗位结果');
    else bad('旧应答覆盖了新岗位的简介', stale.body.slice(0, 60));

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
