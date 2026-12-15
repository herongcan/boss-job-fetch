#!/usr/bin/env node
/**
 * dev/e2e-company-intro.js — 公司简介预览的端到端验证
 *
 * 两件事必须真浏览器验，单测替不了：
 *   1. 从三种 BOSS 页面结构里抠文本——有标题的、只有段落的、只有档案没有介绍的；
 *   2. 点完按钮之后 storage 里**没有多出任何东西**（这是需求：不保存到本地）。
 *
 * 跑法：node dev/e2e-company-intro.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9423;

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

// 三种页面结构，都按 BOSS 真实 DOM 的常见长相摆
const PAGE_WITH_TITLE = `
  <div class="sider-company">
    <a class="company-info" href="/gongsi/abc.html">
      <h3 class="company-name">深圳某某科技有限公司</h3>
      <p>行业：互联网</p>
      <p>规模：1000-9999人</p>
    </a>
    <div class="company-intro">
      <h3>公司介绍</h3>
      <p>我们是一家专注于企业服务的科技公司，成立于 2015 年。核心产品覆盖招聘、薪酬与人事管理。目前服务超过两千家企业客户，团队规模约一千二百人。公司总部位于深圳南山，在北京、上海设有分支。</p>
      <span>查看更多</span>
    </div>
  </div>`;

const PAGE_WITHOUT_TITLE = `
  <div class="sider-company">
    <div class="company-info">
      <h3 class="company-name">上海示例信息技术有限公司</h3>
      <p>行业：企业服务</p>
      <p>规模：100-499人</p>
      <div>示例信息成立于 2012 年，主营数据中台与商业智能分析。客户以零售和制造行业为主，过去三年收入保持年均 40% 增长。团队以研发为主，工程师占比超过六成。</div>
    </div>
  </div>`;

const PAGE_PROFILE_ONLY = `
  <div class="sider-company">
    <div class="company-info">
      <h3 class="company-name">北京某小型工作室</h3>
      <p>行业：文化传媒</p>
      <p>规模：20-99人</p>
      <p>融资阶段：未融资</p>
    </div>
  </div>`;

// 公司主页（/gongsi/）的结构：公司名 + 档案行 + 「公司介绍」标题 + 正文。
// 档案行和标题在同一个容器里，是这次最容易把「行业：xx」混进正文的地方
const PAGE_COMPANY_HOME = `
  <div class="company-info-box">
    <h1 class="company-name">掌上某某科技有限公司</h1>
    <div class="company-info-item">行业：计算机软件</div>
    <div class="company-info-item">规模：20-99人</div>
    <div class="company-info-item">融资阶段：未融资</div>
    <h3 class="company-intro-title">公司介绍</h3>
    <div class="company-intro-content">掌上某某成立于 2013 年，专注移动端工具产品。累计服务用户超过两亿，团队分布在深圳与成都两地。公司自 2019 年起连续盈利，目前处于稳定增长阶段，正在扩充后端与算法团队。</div>
  </div>`;

// 侧栏是「推荐公司」而不是本条岗位的公司：公司主页链接不能从这里取，
// 否则点一下抓回来的是别人家的介绍
const PAGE_RECOMMEND_ONLY = `
  <div class="job-detail">
    <p>负责后端服务的设计与开发，熟悉 Java 与 MySQL。</p>
  </div>
  <div class="recommend-company">
    <a href="/gongsi/other-company.html">推荐公司</a>
  </div>`;

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-intro-' + Date.now());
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
    await waitCdp();
    const SRC = fs.readFileSync(path.join(ROOT, 'company-intro.js'), 'utf8');
    const page = await Cdp.openPage('about:blank');
    await page.eval(`${SRC}\ntrue`);

    console.log('\n== 1. 有「公司介绍」标题：按标题定位 ==');
    const a = await page.eval(`(() => {
      document.body.innerHTML = ${JSON.stringify(PAGE_WITH_TITLE)};
      return CompanyIntro.extract(document);
    })()`);
    if (a.source === 'title') ok('source = title');
    else bad('没走标题分支', a.source);
    if (a.company === '深圳某某科技有限公司') ok('读到公司名：' + a.company);
    else bad('公司名不对', a.company);
    if (a.intro.indexOf('我们是一家专注于企业服务') === 0) ok('正文从段落开头，没带标题文字');
    else bad('正文开头不对', a.intro.slice(0, 30));
    if (a.intro.indexOf('公司介绍') === -1) ok('正文里没有残留「公司介绍」标题');
    else bad('标题没剥干净', a.intro.slice(0, 40));
    if (a.intro.indexOf('查看更多') === -1) ok('「查看更多」按钮文字被剥掉');
    else bad('尾部按钮文字混进正文');
    if (a.intro.length > 80) ok('正文长度 ' + a.chars + ' 字');
    else bad('正文太短', a.chars);

    console.log('\n== 2. 没有标题、只有一段介绍：走最长段落 ==');
    const b = await page.eval(`(() => {
      document.body.innerHTML = ${JSON.stringify(PAGE_WITHOUT_TITLE)};
      return CompanyIntro.extract(document);
    })()`);
    if (b.source === 'block') ok('source = block（兜底命中）');
    else bad('兜底没命中', b.source);
    if (b.intro.indexOf('示例信息成立于 2012 年') >= 0) ok('抓到了介绍段落');
    else bad('段落没抓到', b.intro.slice(0, 30));
    if (b.intro.indexOf('规模：100-499人') === -1) ok('档案短句没被当成简介');
    else bad('档案短句混进正文');

    console.log('\n== 3. 只有档案没有介绍：不要编 ==');
    const c = await page.eval(`(() => {
      document.body.innerHTML = ${JSON.stringify(PAGE_PROFILE_ONLY)};
      return CompanyIntro.extract(document);
    })()`);
    if (c.ok === false) ok('ok = false，没有硬凑一段出来');
    else bad('把档案当简介了', JSON.stringify(c));
    if (c.intro === '') ok('intro 为空');
    else bad('intro 不该有内容', c.intro);
    if (c.company === '北京某小型工作室') ok('档案里的公司名仍能读到（面板用来核对岗位）');
    else bad('公司名没读到', c.company);

    console.log('\n== 3b. 公司主页结构：正文与档案行分离 ==');
    const home = await page.eval(`(() => {
      document.body.innerHTML = ${JSON.stringify(PAGE_COMPANY_HOME)};
      return CompanyIntro.extract(document);
    })()`);
    if (home.ok && home.source === 'title') ok('公司主页也按标题定位到正文');
    else bad('公司主页没提取到', JSON.stringify(home).slice(0, 80));
    if (home.intro.indexOf('掌上某某成立于 2013 年') === 0) ok('正文从第一句开始');
    else bad('正文开头不对', home.intro.slice(0, 40));
    if (home.intro.indexOf('行业：') === -1 && home.intro.indexOf('规模：') === -1) {
      ok('档案行没混进正文（取标题的下一个兄弟，不是整个容器）');
    } else {
      bad('档案行混进正文', home.intro.slice(0, 60));
    }
    if (home.company === '掌上某某科技有限公司') ok('公司名读到了：' + home.company);
    else bad('公司名不对', home.company);
    if (home.homeUrl === '') ok('公司主页自己不再给主页链接（不递归）');
    else bad('公司主页上多出了一个 homeUrl', home.homeUrl);

    console.log('\n== 3c. 公司主页链接只从岗位侧栏取 ==');
    const linkOk = await page.eval(`(() => {
      document.body.innerHTML = ${JSON.stringify(PAGE_WITH_TITLE)};
      return CompanyIntro.extract(document).homeUrl;
    })()`);
    if (linkOk === 'https://www.zhipin.com/gongsi/abc.html') ok('侧栏的相对链接补成绝对地址：' + linkOk);
    else bad('侧栏链接没取到', linkOk);

    const linkBad = await page.eval(`(() => {
      document.body.innerHTML = ${JSON.stringify(PAGE_RECOMMEND_ONLY)};
      return CompanyIntro.extract(document).homeUrl;
    })()`);
    if (linkBad === '') ok('只有「推荐公司」的链接时不返回（不会抓成别人家）');
    else bad('把推荐公司当成了本条岗位的公司', linkBad);

    // 真机 no-home 的退路：侧栏容器里没有链接时，全文档按「链接文字是否属于本公司」找，
    // 加密串里的 ~ 也得放行；推荐区块仍要跳过
    const linkFallback = await page.eval(`(() => {
      document.body.innerHTML = \`
        <div class="recommend-company"><a href="/gongsi/other.html">推荐公司</a></div>
        <div class="company-foot">
          <a href="/gongsi/right~1.html?ka=x">深圳某某科技有限公司</a>
        </div>\`;
      const got = CompanyIntro.extract(document, '深圳某某科技有限公司');
      return { url: got.homeUrl, via: got.homeVia, links: got.homeLinks };
    })()`);
    if (linkFallback.url === 'https://www.zhipin.com/gongsi/right~1.html') ok('没有侧栏容器时按公司名找到主页链接（并放行 ~）：' + linkFallback.url);
    else bad('兜底没找到主页链接', JSON.stringify(linkFallback));
    if (linkFallback.via === 'score') ok('via = score 标明走的是兜底打分');
    else bad('via 不对', linkFallback.via);

    console.log('\n== 4. 面板：点按钮弹窗 + 不写本地 ==');
    const panel = await Cdp.openPage(`chrome-extension://${EXT}/panel.html`);
    await sleep(1500);
    await panel.eval(`(async () => {
      await chrome.storage.local.set({
        jobs: [{
          id: 'intro-1', title: 'Java 后端开发工程师', company: '深圳某某科技有限公司',
          salary: '30-45K', salaryStatus: 'ok', salaryMin: 30, salaryMax: 45,
          industry: '互联网', scale: '1000-9999人', stage: 'C轮',
          location: '深圳·南山区', description: '负责后端服务的设计与开发。',
          url: 'https://www.zhipin.com/job_detail/intro-1.html', crawlTime: '2026-12-14 10:00'
        }],
        detailJob: { job: { id: 'intro-1', title: 'Java 后端开发工程师', company: '深圳某某科技有限公司',
          industry: '互联网', scale: '1000-9999人', stage: 'C轮', description: '负责后端服务的设计与开发。' } }
      });
      return true;
    })()`);
    await panel.eval(`location.reload()`);
    await sleep(1800);

    const before = await panel.eval(`(async () => {
      const all = await chrome.storage.local.get(null);
      return { keys: Object.keys(all).sort().join(','), btn: !!document.getElementById('detailIntro') };
    })()`);
    if (before.btn) ok('详情层出现「公司简介」按钮');
    else bad('按钮没渲染');

    await panel.eval(`document.getElementById('detailIntro').click(); true`);
    await sleep(900);
    const opened = await panel.eval(`({
      visible: !document.getElementById('introLayer').hidden,
      title: document.getElementById('introTitle').textContent,
      body: document.getElementById('introBody').textContent,
      copyDisabled: document.getElementById('introCopy').disabled
    })`);
    if (opened.visible) ok('点一下先弹层（有忙碌态，不会静默无反应）');
    else bad('弹窗没出现');
    if (/公司简介 · 深圳某某科技有限公司/.test(opened.title)) ok('标题带公司名：' + opened.title);
    else bad('标题不对', opened.title);
    // headless 里没有 zhipin 标签页，应该走「先打开任意一个 BOSS 页面」这条提示
    if (/先打开任意一个 BOSS 页面/.test(opened.body)) ok('没有 BOSS 页时给出可执行的提示');
    else bad('提示文案不对', opened.body.slice(0, 50));
    if (opened.copyDisabled) ok('没有正文时复制按钮是禁用的');
    else bad('空正文还能点复制');

    const after = await panel.eval(`(async () => {
      const all = await chrome.storage.local.get(null);
      return { keys: Object.keys(all).sort().join(',') };
    })()`);
    if (after.keys === before.keys) ok('storage 键集合没变（预览不落库）');
    else bad('storage 多了东西', before.keys + ' → ' + after.keys);

    const jobClean = await panel.eval(`(async () => {
      const st = await chrome.storage.local.get('jobs');
      const job = (st.jobs || [])[0] || {};
      return { hasIntro: 'intro' in job || 'companyIntro' in job, bytes: JSON.stringify(job).length };
    })()`);
    if (!jobClean.hasIntro) ok('job 记录里没被塞进简介字段');
    else bad('job 被写入了简介');

    console.log('\n== 5. 关闭：按钮 / 遮罩 / Esc ==');
    await panel.eval(`document.getElementById('introClose').click(); true`);
    await sleep(150);
    if (await panel.eval(`document.getElementById('introLayer').hidden`)) ok('「关闭」能收起弹窗');
    else bad('点关闭没反应');

    await panel.eval(`document.getElementById('detailIntro').click(); true`);
    await sleep(600);
    await panel.eval(`(() => {
      const layer = document.getElementById('introLayer');
      layer.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`);
    await sleep(150);
    if (await panel.eval(`document.getElementById('introLayer').hidden`)) ok('点遮罩收起');
    else bad('点遮罩没反应');

    await panel.eval(`document.getElementById('detailIntro').click(); true`);
    await sleep(600);
    await panel.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true`);
    await sleep(150);
    const escState = await panel.eval(`({
      intro: document.getElementById('introLayer').hidden,
      detail: document.getElementById('detailLayer').hidden
    })`);
    if (escState.intro) ok('Esc 关的是弹窗');
    else bad('Esc 没关弹窗');
    if (!escState.detail) ok('Esc 没有连详情层一起关掉（先关最上层）');
    else bad('Esc 把详情层也关了');

    console.log('\n== 6. 失败分支与来源标注（直接调渲染，不联网）==');
    // 取数链路由 dev/e2e-intro-fetch.js 负责；这里只管「拿到各种回答时怎么显示」
    const failed = await panel.eval(`(() => {
      renderIntro({ ok: false, reason: 'security' });
      const btn = document.getElementById('introFetch');
      return {
        hidden: btn.hidden,
        text: btn.textContent,
        body: document.getElementById('introBody').textContent,
        copyDisabled: document.getElementById('introCopy').disabled
      };
    })()`);
    if (failed.body.indexOf('安全验证') >= 0) ok('被拦时明说「安全验证」，并告诉人怎么解');
    else bad('失败原因没翻成人话', failed.body.slice(0, 60));
    if (!failed.hidden && failed.text === '重试') ok('失败后给「重试」，不是消失');
    else bad('失败后没留重试入口', JSON.stringify(failed));
    if (failed.copyDisabled) ok('没有正文时复制仍是禁用');
    else bad('空正文还能点复制');

    const noHome = await panel.eval(`(() => {
      renderIntro({ ok: false, reason: 'no-home', homeUrl: '' });
      return {
        hidden: document.getElementById('introFetch').hidden,
        body: document.getElementById('introBody').textContent
      };
    })()`);
    if (noHome.body.indexOf('没找到公司主页入口') >= 0) ok('没有主页入口时说得具体（no-home）');
    else bad('no-home 文案不对', noHome.body.slice(0, 50));
    if (!noHome.hidden) ok('这种失败也给重试（页面可能只是没加载全）');

    // 侧栏实际宽度约 400px：标题两行 + 底部按钮的排布靠这张图核对
    await panel.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 720, deviceScaleFactor: 2, mobile: false });
    await sleep(300);
    fs.mkdirSync(path.join(__dirname, 'shots'), { recursive: true });
    const failShot = await panel.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(__dirname, 'shots', 'intro-home.png'), Buffer.from(failShot.data, 'base64'));
    info('失败态截图 → dev/shots/intro-home.png');

    const gotHome = await panel.eval(`(() => {
      renderIntro({ ok: true, intro: '掌上某某成立于 2013 年，专注移动端工具产品。团队分布深圳与成都。',
        chars: 36, from: 'home', homeUrl: 'https://www.zhipin.com/gongsi/abc.html' });
      return {
        hidden: document.getElementById('introFetch').hidden,
        chip: document.getElementById('introMeta').textContent,
        body: document.getElementById('introBody').textContent,
        copyDisabled: document.getElementById('introCopy').disabled,
        title: document.getElementById('introTitle').textContent
      };
    })()`);
    if (gotHome.hidden) ok('抓到正文后按钮自动收起');
    else bad('抓到正文还留着按钮');
    if (gotHome.chip.indexOf('公司主页') >= 0) ok('meta 标出正文来源：公司主页');
    else bad('没标来源', gotHome.chip);
    if (gotHome.body.indexOf('专注移动端工具产品') >= 0) ok('正文显示出来了');
    else bad('正文没渲染', gotHome.body.slice(0, 40));
    if (!gotHome.copyDisabled) ok('有正文后复制可用');
    else bad('有正文但复制仍禁用');
    if (gotHome.title.indexOf('公司简介 · ') === 0) ok('标题仍带公司名（两行显示，见 CSS）');
    else bad('标题没带公司名', gotHome.title);

    // 主页没读到、用职位页片段顶上：必须标出来，别让人以为这就是完整介绍
    const gotDetail = await panel.eval(`(() => {
      renderIntro({ ok: true, intro: '我们是一家专注企业服务的公司。', chars: 15, from: 'detail',
        reason: 'home-empty', detail: 'links=1;via=brand;home=empty' });
      return {
        chip: document.getElementById('introMeta').textContent,
        body: document.getElementById('introBody').textContent,
        code: (document.querySelector('#introBody .intro-code') || {}).textContent || '',
        retryHidden: document.getElementById('introFetch').hidden
      };
    })()`);
    if (gotDetail.chip.indexOf('职位页片段') >= 0) ok('片段来源被标成「职位页片段」');
    else bad('片段没标来源', gotDetail.chip);
    if (gotDetail.body.indexOf('被截断的片段') >= 0) ok('正文下方说明它可能不完整');
    else bad('没提醒可能截断', gotDetail.body.slice(-50));
    if (gotDetail.code.indexOf('home-empty') >= 0 && gotDetail.code.indexOf('home=empty') >= 0) {
      ok('片段下方带出主页失败诊断：' + gotDetail.code.slice(0, 50));
    } else {
      bad('片段模式没有诊断信息', gotDetail.code);
    }
    if (!gotDetail.retryHidden) ok('片段模式保留「重试」，可以再取一次完整版');
    else bad('片段模式没有重试入口');

    const afterGate = await panel.eval(`(async () => {
      const all = await chrome.storage.local.get(null);
      return { keys: Object.keys(all).sort().join(',') };
    })()`);
    if (afterGate.keys === before.keys) ok('整轮公司简介操作后 storage 键集合不变（仍然零落库）');
    else bad('storage 被写入了', before.keys + ' → ' + afterGate.keys);

    panel.close();
  } catch (error) {
    bad('执行中断', (error && error.message) || String(error));
  }

  console.log('');
  if (fails === 0) {
    console.log('全部通过');
    cleanup();
    process.exit(0);
  }
  console.log(fails + ' 项失败');
  cleanup();
  process.exit(1);
})();
