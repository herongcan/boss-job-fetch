#!/usr/bin/env node
/**
 * dev/e2e-competitive.js — 数据页「竞争力分析（表格勾选批量）」端到端验证（离线，不连真站）
 *
 * 本地 HTTPS 冒充 www.zhipin.com：伪造 BOSS 列表页（带 window._PAGE.token + cookie bst）
 * 与 wapi 接口（会员信息 / 道具列表 / 道具统计 / 沟通职位 / 扣次数 / 竞争力报告），
 * 验证整条链路：
 *   1) 未勾选岗位时工具栏「竞争力分析」禁用；勾选 N 条后文案变「竞争力分析（N）」可点；
 *   2) 点击后检测会员状态与次数，面板列表只展示表格勾选的岗位（不再要求先在 BOSS 沟通过），出批量确认区；
 *   3) 确认区算出本次分析条数 / 消耗次数：不在 BOSS 沟通名单里的勾选岗位也照常分析、次数不够的排不上；
 *   4) 取消勾选 / 重勾后面板列表实时更新；
 *   5) 确认开始：逐条 POST use 扣 1 次 → 拉 report → 解析百分比 → 落库 → 刷新次数与表格徽标；
 *   6) 单条「分析」按钮仍可用；
 *   7) use 返回 600050（次数用完）：第一条失败即停止后续、不拉 report、不写库；
 *   8) 未开通 VIP 且没有可用次数 → 只提示、不出确认区；
 *   9) 没有 BOSS 标签页 → 明确提示；
 *  10) 多个 BOSS 标签页：旧标签页无响应时自动换页，全部无应答给出尝试数量。
 *
 * 跑法：node dev/e2e-competitive.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const CDP_PORT = 9450;
const HTTPS_PORT = 9451;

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

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => resolve(body));
  });
}

function pageHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>伪造 BOSS 列表页</title></head>
<body>
  <h1>BOSS 直聘（测试页）</h1>
  <script>window._PAGE = { token: 'tok-abc|def', userId: '42' };</script>
</body></html>`;
}

const REPORT = {
  rank: 11,
  commNum: 259,
  securityId: 'sec-1',
  lid: 'lid-1',
  salaryDesc: '25-40K',
  job: {
    jobName: 'Java开发工程师（风控）',
    locationName: '深圳·南山区',
    experienceName: '3-5年',
    degreeName: '本科',
    brand: { name: '甲公司' }
  },
  bossInfo: { name: '张先生', encryptId: 'boss-1', tiny: '' },
  reportDataJson: {
    CVMatch: [
      { factor: 'CV_30', rate: 1.2, isCur: false },
      { factor: 'CV_50', rate: 2.3, isCur: false },
      { factor: 'CV_80', rate: 12.4, isCur: false },
      { factor: 'CV_80_Plus', rate: 84.1, isCur: true }
    ],
    Degree: [
      { factor: 'Degree_Junior', rate: 10.4, isCur: false },
      { factor: 'Degree_Bachelor', rate: 58.2, isCur: true },
      { factor: 'Degree_Master', rate: 31.4, isCur: false }
    ],
    Experience: [
      { factor: 'Exp_Fresh', rate: 1.1, isCur: false },
      { factor: 'Exp_1_3', rate: 10.2, isCur: false },
      { factor: 'Exp_3_5', rate: 39.4, isCur: true },
      { factor: 'Exp_5_10', rate: 49.3, isCur: false }
    ],
    Salary_Dynamic: [
      { factor: 'Salary_NO', rate: 5.2, isCur: false },
      { factor: 'Salary_Min', name: '11-23k', rate: 47.9, isCur: true }
    ],
    Communicate: [
      { factor: 'Comm_Boss_Ignore', rate: 29.3, isCur: false },
      { factor: 'Comm_Comm', rate: 10, isCur: true },
      { factor: 'Comm_Interview', rate: 60.7, isCur: false }
    ]
  }
};

const serverState = {
  vip: { vipStatus: 1, endDate: '2026.12.31', privilegeCount: 10 },
  myItems: [
    { itemType: 48, itemName: '简历刷新', encryptItemType: 'encRefresh', encryptItemId: 'r1' },
    { itemType: 51, itemName: '竞争分析器', encryptItemType: 'encComp', encryptItemId: 'c1' }
  ],
  instances: {
    usingList: [],
    newList: [{ encryptUserItemId: 'ui-1', itemName: '竞争分析器', totalCount: 4, expireStr: '2026.12.31' }],
    usedList: []
  },
  useCode: 0,
  report: REPORT,
  jobList: [
    { id: 1, encryptId: 'job-1', positionName: 'Java开发工程师', company: '甲公司', salary: '25-40K', city: '深圳', experienceName: '3-5年', degreeName: '本科' },
    { id: 2, encryptId: 'job-2', positionName: '后端架构师', company: '乙公司', salary: '30-50K', city: '深圳', experienceName: '5-10年', degreeName: '本科' }
  ]
};

const requests = [];

async function waitUntil(page, expr, timeout) {
  const end = Date.now() + (timeout || 8000);
  let last = null;
  while (Date.now() < end) {
    try {
      last = await page.eval(expr);
      if (last) return last;
    } catch (e) { last = String(e); }
    await sleep(150);
  }
  return last;
}

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const tmpDir = path.join(os.tmpdir(), 'wb-e2e-comp-' + Date.now());
  const profileDir = path.join(tmpDir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  info('扩展 ID: ' + EXT);

  const server = https.createServer(makeCert(tmpDir), async (req, res) => {
    const url = new URL(req.url, 'https://www.zhipin.com');
    const p = url.pathname;
    const sendJson = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };

    if (p.startsWith('/wapi/')) {
      const body = req.method === 'POST' ? await readBody(req) : '';
      requests.push({
        path: p,
        method: req.method,
        query: url.search,
        body: body,
        at: Date.now(),
        headers: {
          token: req.headers.token || '',
          zpToken: req.headers.zp_token || '',
          xrw: req.headers['x-requested-with'] || ''
        }
      });
    }

    if (p === '/web/geek/job') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'bst=bst-123; Path=/; Secure'
      });
      res.end(pageHtml());
      return;
    }
    if (p === '/wapi/zpitem/geek/vip/info') {
      sendJson({ code: 0, zpData: { geekVipInfo: serverState.vip } });
      return;
    }
    if (p === '/wapi/zpitem/web/geek/getMyItem') {
      sendJson({ code: 0, zpData: { myItemList: serverState.myItems, itemList: serverState.myItems } });
      return;
    }
    if (p === '/wapi/zpitem/web/userItem/myitem/statistics.json') {
      sendJson({ code: 0, zpData: { myItemListBeanUnite: serverState.instances } });
      return;
    }
    if (p === '/wapi/zpitem/web/competitive/selectJob.json') {
      sendJson({ code: 0, zpData: { jobList: serverState.jobList, hasMore: false } });
      return;
    }
    if (p === '/wapi/zpitem/web/competitive/use') {
      if (serverState.riskMode === '403') {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body>请完成安全验证</body></html>');
        return;
      }
      if (serverState.useCode !== 0) {
        sendJson({ code: serverState.useCode, message: '道具次数已用完' });
        return;
      }
      const first = serverState.instances.newList[0];
      if (first && first.totalCount > 0) first.totalCount -= 1;
      sendJson({ code: 0, zpData: {} });
      return;
    }
    if (p === '/wapi/zpitem/web/competitive/report.json') {
      sendJson({ code: 0, zpData: serverState.report });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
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
      await chrome.storage.local.set({ jobs: [
        { id: 'job-1', title: 'Java开发工程师', company: '甲公司', salary: '25-40K', salaryStatus: 'ok', location: '深圳', skills: [], description: '负责后端开发', url: 'https://www.zhipin.com/job_detail/job-1.html' },
        { id: 'job-2', title: '后端架构师', company: '乙公司', salary: '30-50K', salaryStatus: 'ok', location: '深圳', skills: [], description: '负责架构', url: 'https://www.zhipin.com/job_detail/job-2.html' },
        { id: 'job-3', title: '前端工程师', company: '丙公司', salary: '20-30K', salaryStatus: 'ok', location: '深圳', skills: [], description: '负责前端', url: 'https://www.zhipin.com/job_detail/job-3.html' }
      ] });
      return true;
    })()`);
    seed.close();
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${seed.targetId}`).catch(() => {});
    await sleep(400);

    // 打开一个伪造的 BOSS 页面，让 content script 注入（token 与 cookie 都在这个页面上）
    const boss = await Cdp.openPage('https://www.zhipin.com/web/geek/job');
    await sleep(1800);

    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);
    await dash.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(300);

    const readUi = () => dash.eval(`(() => {
      const btn = document.getElementById('btnCompetitive');
      const body = document.getElementById('compBody');
      const box = document.getElementById('compConfirm');
      return {
        btn: { text: btn.textContent, disabled: btn.disabled, title: btn.title },
        panelShown: document.getElementById('compPanel').style.display !== 'none',
        summary: document.getElementById('compSummary').textContent,
        text: body ? body.innerText : '',
        rows: Array.from(document.querySelectorAll('#compBody .comp-job')).map((li) => {
          const b = li.querySelector('button[data-comp-run]');
          return { id: b ? b.dataset.compRun : '', text: li.innerText, btnText: b ? b.textContent : '', btnDisabled: b ? b.disabled : null };
        }),
        confirm: {
          open: !!box && !box.hidden,
          title: document.getElementById('compConfirmTitle').textContent,
          meta: document.getElementById('compConfirmMeta').textContent,
          note: document.getElementById('compConfirmNote').innerText,
          startText: document.getElementById('compStart').textContent,
          startDisabled: document.getElementById('compStart').disabled
        },
        toast: document.getElementById('toast').textContent
      };
    })()`);
    const readJobs = () => dash.eval(`(async () => (await chrome.storage.local.get('jobs')).jobs || [])()`);
    const clickPick = (id) => dash.eval(`(() => {
      const box = document.querySelector('#tableWrap tbody tr[data-row="${id}"] input[data-pick]');
      if (!box) return false;
      box.click();
      return true;
    })()`);

    console.log('\n== 1. 入口：未勾选岗位时「竞争力分析」禁用 ==');
    let p = await readUi();
    if (!p.panelShown) ok('默认不展开竞争力分析面板');
    else bad('面板默认不该展开');
    if (p.btn.disabled && p.btn.text === '竞争力分析') ok('未勾选时按钮禁用，文案：' + p.btn.text);
    else bad('按钮初始状态不对', JSON.stringify(p.btn));
    if (/先勾选岗位/.test(p.btn.title)) ok('禁用按钮悬停提示：先勾选岗位');
    else bad('禁用提示不对', p.btn.title);

    console.log('\n== 2. 勾选后才可点，按钮显示勾选数 ==');
    if (!(await clickPick('job-3'))) bad('找不到 job-3 的勾选框');
    await waitUntil(dash, `document.getElementById('btnCompetitive').textContent === '竞争力分析（1）'`);
    p = await readUi();
    if (!p.btn.disabled && p.btn.text === '竞争力分析（1）') ok('勾选 1 条（job-3）→ 按钮可点：' + p.btn.text);
    else bad('勾选 1 条按钮状态不对', JSON.stringify(p.btn));
    await clickPick('job-1');
    await waitUntil(dash, `document.getElementById('btnCompetitive').textContent === '竞争力分析（2）'`);
    p = await readUi();
    if (p.btn.text === '竞争力分析（2）') ok('勾选 2 条 → 按钮文案：' + p.btn.text);
    else bad('勾选 2 条按钮文案不对', p.btn.text);
    await clickPick('job-3');
    await waitUntil(dash, `document.getElementById('btnCompetitive').textContent === '竞争力分析（1）'`);
    p = await readUi();
    if (p.btn.text === '竞争力分析（1）' && /对勾选的 1 个岗位/.test(p.btn.title)) ok('取消勾选 job-3 → 按钮回到「竞争力分析（1）」');
    else bad('取消勾选后按钮不对', JSON.stringify(p.btn));

    console.log('\n== 3. 点按钮：检测会员 → 列表只展示勾选岗位 + 出批量确认区 ==');
    await dash.eval(`document.getElementById('btnCompetitive').click()`);
    await waitUntil(dash, `(() => { const b = document.getElementById('compConfirm'); const body = document.getElementById('compBody'); return b && !b.hidden && body && /VIP/.test(body.innerText) && document.querySelectorAll('#compBody .comp-job').length > 0; })()`, 10000);
    p = await readUi();
    if (p.panelShown) ok('面板已展开');
    else bad('面板没展开');
    if (p.confirm.open) ok('批量确认区已出现');
    else bad('确认区没出现');
    if (p.confirm.title === '批量竞争力分析 · 已勾选 1 个岗位') ok('确认区标题：' + p.confirm.title);
    else bad('确认区标题不对', p.confirm.title);
    if (p.confirm.meta === '本次分析 1 条 · 消耗 1 次') ok('确认区汇总：' + p.confirm.meta);
    else bad('确认区汇总不对', p.confirm.meta);
    if (/当前可用 4 次/.test(p.confirm.note)) ok('确认区说明当前可用次数：4 次');
    else bad('确认区可用次数说明不对', p.confirm.note);
    if (/将分析已勾选的 1 个岗位/.test(p.confirm.note)) ok('确认区列出本次分析的岗位');
    else bad('确认区缺少分析名单', p.confirm.note);
    if (p.confirm.startText === '开始分析（1 条）' && !p.confirm.startDisabled) ok('开始按钮：' + p.confirm.startText);
    else bad('开始按钮状态不对', JSON.stringify({ t: p.confirm.startText, d: p.confirm.startDisabled }));
    if (/VIP 已开通/.test(p.text) && /有效期至 2026\.12\.31/.test(p.text)) ok('会员状态：VIP 已开通（有效期至 2026.12.31）');
    else bad('会员状态显示不对', p.text.slice(0, 200));
    if (/竞争分析器：可用\s*4\s*次/.test(p.text)) ok('竞争分析器可用次数：4 次');
    else bad('可用次数显示不对', p.text.slice(0, 200));
    if (p.summary === '可用 4 次') ok('面板右上角摘要：' + p.summary);
    else bad('摘要不对', p.summary);
    if (p.rows.length === 1 && p.rows[0].id === 'job-1') ok('面板只展示勾选的 1 个岗位（job-1），未勾选的 job-2 不出现');
    else bad('职位列表没按勾选展示', JSON.stringify(p.rows.map((r) => r.id)));
    if (/Java开发工程师/.test(p.rows[0].text) && /甲公司/.test(p.rows[0].text) && /25-40K/.test(p.rows[0].text)) ok('职位行带职位名 / 公司 / 薪资');
    else bad('职位行信息不全', p.rows[0].text.slice(0, 120));
    if (p.rows[0].btnText === '分析（耗 1 次）' && !p.rows[0].btnDisabled) ok('单条按钮提示消耗次数：' + p.rows[0].btnText);
    else bad('分析按钮文案不对', JSON.stringify(p.rows[0].btnText));

    const vipReq = requests.find((r) => r.path === '/wapi/zpitem/geek/vip/info');
    if (vipReq && vipReq.headers.token === 'tok-abc' && vipReq.headers.zpToken === 'bst-123' && vipReq.headers.xrw === 'XMLHttpRequest') {
      ok('wapi 请求头齐全：token=tok-abc / zp_token=bst-123 / X-Requested-With');
    } else bad('请求头不对', JSON.stringify(vipReq && vipReq.headers));
    const statReq = requests.find((r) => r.path === '/wapi/zpitem/web/userItem/myitem/statistics.json');
    if (statReq && /encryptItemType=encComp/.test(statReq.query)) ok('按竞争分析器类型查可用次数：' + statReq.query.replace(/&_=\d+/, ''));
    else bad('统计请求没带道具类型', statReq && statReq.query);
    const jobReq = requests.find((r) => r.path === '/wapi/zpitem/web/competitive/selectJob.json');
    if (!jobReq) ok('不再拉取 BOSS 沟通职位名单（selectJob.json 未请求）');
    else bad('不应再请求 selectJob.json', jobReq.query);

    await dash.eval(`document.getElementById('compCancel').click()`);
    await waitUntil(dash, `document.getElementById('compConfirm').hidden`);
    p = await readUi();
    if (!p.confirm.open) ok('点「取消」收起确认区');
    else bad('取消没生效');

    console.log('\n== 4. 不在 BOSS 沟通名单里的勾选岗位同样计入分析；列表随勾选实时更新 ==');
    await clickPick('job-3');
    await waitUntil(dash, `document.getElementById('btnCompetitive').textContent === '竞争力分析（2）'`);
    await dash.eval(`document.getElementById('btnCompetitive').click()`);
    await waitUntil(dash, `!document.getElementById('compConfirm').hidden && document.getElementById('compConfirmTitle').textContent.indexOf('已勾选 2 个岗位') >= 0`, 10000);
    p = await readUi();
    if (p.confirm.title === '批量竞争力分析 · 已勾选 2 个岗位') ok('确认区标题：' + p.confirm.title);
    else bad('确认区标题不对', p.confirm.title);
    if (p.confirm.meta === '本次分析 2 条 · 消耗 2 次') ok('勾选的 job-1 + job-3（不在 BOSS 沟通名单）都计入：' + p.confirm.meta);
    else bad('不在沟通名单的勾选岗位没计入', p.confirm.meta);
    if (/将分析已勾选的 2 个岗位/.test(p.confirm.note) && /前端工程师/.test(p.confirm.note) && !/跳过|不在/.test(p.confirm.note)) ok('确认区列出 2 个勾选岗位（含前端工程师），没有跳过提示');
    else bad('确认区文案不对', p.confirm.note);
    if (p.confirm.startText === '开始分析（2 条）' && !p.confirm.startDisabled) ok('开始按钮：' + p.confirm.startText);
    else bad('开始按钮不对', JSON.stringify({ t: p.confirm.startText, d: p.confirm.startDisabled }));
    if (p.rows.length === 2 && p.rows[0].id === 'job-1' && p.rows[1].id === 'job-3' && !p.rows.some((r) => r.id === 'job-2')) ok('面板只展示勾选的 job-1 / job-3，不展示未勾选的 job-2');
    else bad('面板列表与勾选不一致', JSON.stringify(p.rows.map((r) => r.id)));
    await dash.eval(`document.getElementById('compCancel').click()`);
    await waitUntil(dash, `document.getElementById('compConfirm').hidden`);
    await clickPick('job-3');
    await clickPick('job-2');
    await waitUntil(dash, `document.getElementById('btnCompetitive').textContent === '竞争力分析（2）'`);
    p = await readUi();
    if (p.panelShown && p.rows.length === 2 && p.rows[0].id === 'job-1' && p.rows[1].id === 'job-2') ok('取消勾选 job-3 / 勾选 job-2 后面板列表实时变为 job-1 / job-2');
    else bad('面板列表没随勾选更新', JSON.stringify(p.rows.map((r) => r.id)));

    console.log('\n== 5. 批量分析 2 条：逐条扣 1 次 → 抓报告 → 解析 → 落库 ==');
    await dash.eval(`document.getElementById('btnCompetitive').click()`);
    await waitUntil(dash, `!document.getElementById('compConfirm').hidden && document.getElementById('compConfirmMeta').textContent === '本次分析 2 条 · 消耗 2 次'`, 10000);
    p = await readUi();
    if (p.confirm.meta === '本次分析 2 条 · 消耗 2 次') ok('确认区：' + p.confirm.meta);
    else bad('本次批量汇总不对', p.confirm.meta);
    {
      const shotDir = path.join(__dirname, 'shots');
      fs.mkdirSync(shotDir, { recursive: true });
      await dash.eval(`document.getElementById('compConfirm').scrollIntoView({ block: 'start' })`);
      await sleep(300);
      const shotC = await dash.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(shotDir, 'competitive-confirm.png'), Buffer.from(shotC.data, 'base64'));
    }
    const beforeUse = requests.length;
    await dash.eval(`document.getElementById('compStart').click()`);
    await waitUntil(dash, `/竞争力分析完成：成功 2 条/.test(document.getElementById('toast').textContent)`, 20000);
    await waitUntil(dash, `(async () => { const js = (await chrome.storage.local.get('jobs')).jobs || []; return js.filter((j) => j.competitive && j.competitive.total === 259).length === 2; })()`, 12000);
    await waitUntil(dash, `document.getElementById('compSummary').textContent === '可用 2 次'`, 10000);
    await sleep(300);
    p = await readUi();
    const after = await readJobs();
    const j1 = after.find((x) => x.id === 'job-1') || {};
    const j2 = after.find((x) => x.id === 'job-2') || {};
    if (j1.competitive && j1.competitive.rank === 11 && j1.competitive.total === 259 && j1.competitive.exceed === 95.75) {
      ok('job-1 落库：第 11 / 259 人 · 超过 95.75% 竞争者');
    } else bad('job-1 落库数据不对', JSON.stringify(j1.competitive));
    if (j2.competitive && j2.competitive.rank === 11 && j2.competitive.total === 259 && j2.competitive.exceed === 95.75) {
      ok('job-2 落库：第 11 / 259 人 · 超过 95.75% 竞争者');
    } else bad('job-2 落库数据不对', JSON.stringify(j2.competitive));
    const dims = (j2.competitive && j2.competitive.dims) || [];
    const dimMap = {};
    dims.forEach((d) => { dimMap[d.name] = d.text; });
    if (dims.length === 5 && dimMap['简历匹配度'] === '超过 15.9%' && dimMap['学历'] === '超过 10.4%' && dimMap['工作经验'] === '超过 11.3%' && dimMap['期望薪酬'] === '超过 5.2%' && dimMap['沟通进度'] === '超过 29.3%') {
      ok('五个维度百分比（保留 1 位小数）：简历匹配度 15.9% / 学历 10.4% / 工作经验 11.3% / 期望薪酬 5.2% / 沟通进度 29.3%');
    } else bad('维度百分比不对', JSON.stringify(dimMap));
    if (j2.competitive && j2.competitive.title === 'Java开发工程师（风控）' && j2.competitive.company === '甲公司') ok('报告里带回职位 / 公司名');
    else bad('报告职位信息不对', JSON.stringify({ t: j2.competitive && j2.competitive.title, c: j2.competitive && j2.competitive.company }));

    const batchReqs = requests.slice(beforeUse);
    const useReqs = batchReqs.filter((r) => r.path === '/wapi/zpitem/web/competitive/use');
    if (useReqs.length === 2) ok('批量一共调用 2 次 use（每条 1 次）');
    else bad('use 次数不对', String(useReqs.length));
    if (useReqs[0] && useReqs[0].method === 'POST' && /encryptUserItemId=ui-1/.test(useReqs[0].body) && /encryptJobId=job-1/.test(useReqs[0].body)
      && useReqs[1] && /encryptJobId=job-2/.test(useReqs[1].body)) {
      ok('use 依次带上 encryptJobId=job-1 → job-2，encryptUserItemId=ui-1');
    } else bad('批量 use 请求不对', JSON.stringify(useReqs.map((r) => ({ m: r.method, b: r.body }))));
    const repReqs = batchReqs.filter((r) => r.path === '/wapi/zpitem/web/competitive/report.json');
    if (repReqs.length === 2 && /encryptJobId=job-1/.test(repReqs[0].query) && /encryptJobId=job-2/.test(repReqs[1].query)) {
      ok('两条都拉了 report（带 encryptJobId）');
    } else bad('批量 report 请求不对', JSON.stringify(repReqs.map((r) => r.query)));
    const useGap = useReqs.length === 2 ? useReqs[1].at - useReqs[0].at : 0;
    if (useGap >= 1400) ok(`反风控节流生效：两条 use 间隔 ${useGap}ms（≥1.5s 随机间隔附近）`);
    else bad('批量间隔过短，没走反风控节流', String(useGap) + 'ms');

    if (p.summary === '可用 2 次') ok('批量完成后剩余次数刷新：' + p.summary);
    else bad('次数没刷新', p.summary);
    if (/批量分析完成：成功 2 条（共 2 条）/.test(p.text)) ok('面板显示批量汇总：批量分析完成：成功 2 条（共 2 条）');
    else bad('面板缺少批量汇总', p.text.slice(0, 200));
    if (p.btn.disabled && p.btn.text === '竞争力分析') ok('批量完成后勾选重置：按钮回到「竞争力分析」并禁用');
    else bad('批量完成后勾选没重置', JSON.stringify(p.btn));
    if (/还没有勾选岗位/.test(p.text)) ok('批量完成后面板回到未勾选提示');
    else bad('批量完成后面板文案不对', p.text.slice(0, 200));
    const resetCheck = await dash.eval(`(() => ({
      rows: Array.from(document.querySelectorAll('#tableWrap tbody input[data-pick]')).map((el) => el.checked),
      all: (document.getElementById('pickAll') || {}).checked
    }))()`);
    if (resetCheck.rows.length > 0 && resetCheck.rows.every((v) => !v) && !resetCheck.all) ok('批量完成后表格勾选框全部取消（含全选框）');
    else bad('表格勾选没清空', JSON.stringify(resetCheck));
    await clickPick('job-1');
    await clickPick('job-2');
    await waitUntil(dash, `document.getElementById('btnCompetitive').textContent === '竞争力分析（2）'`);
    p = await readUi();
    if (p.rows.length === 2 && p.rows.every((r) => /第 11 \/ 259 人 · 超过 95\.75% 竞争者/.test(r.text))) ok('重新勾选后两条职位行都显示排名百分比');
    else bad('职位行结果不对', JSON.stringify(p.rows.map((r) => r.text.slice(0, 60))));
    if (/简历匹配度 超过 15\.9%/.test(p.rows[0].text) && /沟通进度 超过 29\.3%/.test(p.rows[0].text)) ok('职位行显示各维度百分比（1 位小数，不翻转成排名前）');
    else bad('职位行维度不全', p.rows[0].text.slice(0, 120));
    if (p.rows.every((r) => r.btnText === '重新分析（耗 1 次）' && !r.btnDisabled)) ok('两条按钮变为「重新分析（耗 1 次）」');
    else bad('按钮文案没更新', JSON.stringify(p.rows.map((r) => r.btnText)));
    if (!p.btn.disabled && p.btn.text === '竞争力分析（2）') ok('重新勾选后按钮可点：' + p.btn.text);
    else bad('重新勾选后按钮状态不对', JSON.stringify(p.btn));

    const tableInfo = await dash.eval(`(() => {
      const readComp = (id) => {
        const tr = document.querySelector('#tableWrap tbody tr[data-row="' + id + '"]');
        const td = tr ? tr.querySelector('td.comp') : null;
        const cell = td ? td.querySelector('.comp-cell') : null;
        const bar = cell ? cell.querySelector('.comp-bar i') : null;
        return {
          text: td ? td.textContent.trim() : '',
          cls: cell ? cell.className : '',
          pct: cell ? cell.querySelector('.comp-pct').textContent : '',
          barWidth: bar ? bar.style.width : '',
          title: td ? td.getAttribute('title') : ''
        };
      };
      return { j1: readComp('job-1'), j2: readComp('job-2'), j3: readComp('job-3') };
    })()`);
    if (tableInfo.j1.pct === '95.75%' && tableInfo.j2.pct === '95.75%') ok('表格竞争力列两行都显示 95.75%');
    else bad('竞争力列百分比不对', JSON.stringify(tableInfo));
    if (/comp-cell comp-high/.test(tableInfo.j1.cls) && tableInfo.j1.barWidth === '95.75%') ok('竞争力列带分级配色（comp-high）与迷你条（宽 95.75%）');
    else bad('竞争力列样式不对', JSON.stringify(tableInfo.j1));
    if (/第 11 \/ 259 人 · 超过 95\.75% 竞争者/.test(tableInfo.j1.title)) ok('竞争力列悬停说明：' + tableInfo.j1.title.split('\n')[0]);
    else bad('竞争力列 title 不对', tableInfo.j1.title);
    if (tableInfo.j3.text === '—' && !/comp-cell/.test(tableInfo.j3.cls)) ok('未分析的 job-3 竞争力列显示 —');
    else bad('job-3 不该有竞争力结果', JSON.stringify(tableInfo.j3));

    const shotDir = path.join(__dirname, 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    await dash.eval(`document.getElementById('compPanel').scrollIntoView({ block: 'start' })`);
    await sleep(400);
    const shot = await dash.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'competitive.png'), Buffer.from(shot.data, 'base64'));
    info('截图 → dev/shots/competitive.png');

    console.log('\n== 6. 面板内单条「分析」按钮仍可用（重新分析耗 1 次） ==');
    const beforeSingle = requests.length;
    await dash.eval(`document.querySelector('#compBody [data-comp-run="job-1"]').click()`);
    await waitUntil(dash, `/已抓取：第 11 \/ 259 人/.test(document.getElementById('toast').textContent)`, 12000);
    await waitUntil(dash, `document.getElementById('compSummary').textContent === '可用 1 次'`, 10000);
    const singleReqs = requests.slice(beforeSingle);
    const singleUse = singleReqs.find((r) => r.path === '/wapi/zpitem/web/competitive/use');
    if (singleUse && /encryptJobId=job-1/.test(singleUse.body) && singleReqs.some((r) => r.path === '/wapi/zpitem/web/competitive/report.json')) {
      ok('单条重新分析：POST use（job-1）→ report');
    } else bad('单条分析请求不对', JSON.stringify(singleReqs.map((r) => r.path)));
    p = await readUi();
    if (p.summary === '可用 1 次') ok('单条完成后剩余次数：' + p.summary);
    else bad('单条后次数没刷新', p.summary);

    if (p.rows.some((r) => /简历匹配度 超过 15\.9%/.test(r.text))) ok('面板行展示保留 1 位小数的维度百分比');
    else bad('面板行缺少 15.9% 维度', JSON.stringify(p.rows));

    console.log('\n== 6b. 「刷新（不扣次数）」：只读 report.json，不调 use、不扣次数 ==');
    const hasRefreshBtn = await dash.eval(`!!document.querySelector('#compBody [data-comp-refresh="job-1"]')`);
    if (hasRefreshBtn) ok('已分析岗位显示「刷新（不扣次数）」按钮');
    else bad('缺少刷新按钮');
    const beforeRefresh = requests.length;
    await dash.eval(`document.querySelector('#compBody [data-comp-refresh="job-1"]').click()`);
    await waitUntil(dash, `/已刷新（未消耗次数）：第 11 \/ 259 人/.test(document.getElementById('toast').textContent)`, 12000);
    const refreshReqs = requests.slice(beforeRefresh);
    if (!refreshReqs.some((r) => r.path === '/wapi/zpitem/web/competitive/use') && refreshReqs.some((r) => r.path === '/wapi/zpitem/web/competitive/report.json')) {
      ok('刷新只发 report.json，没有任何 use 请求');
    } else bad('刷新意外调用了 use', JSON.stringify(refreshReqs.map((r) => r.path)));
    await waitUntil(dash, `document.getElementById('compSummary').textContent === '可用 1 次'`, 10000);
    p = await readUi();
    if (p.summary === '可用 1 次') ok('刷新后剩余次数不变：' + p.summary);
    else bad('刷新后次数变了', p.summary);

    console.log('\n== 7. 可用次数不够：确认区截断排不上的岗位 ==');
    serverState.instances.newList[0].totalCount = 1;
    await dash.eval(`document.getElementById('btnCompetitive').click()`);
    await waitUntil(dash, `!document.getElementById('compConfirm').hidden && document.getElementById('compConfirmMeta').textContent === '本次分析 1 条 · 消耗 1 次'`, 10000);
    p = await readUi();
    if (p.confirm.meta === '本次分析 1 条 · 消耗 1 次') ok('可用 1 次 → 只排 1 条：' + p.confirm.meta);
    else bad('次数截断不对', p.confirm.meta);
    if (/当前可用 1 次/.test(p.confirm.note) && /可用次数不够，另有 1 个勾选岗位本次排不上/.test(p.confirm.note)) ok('确认区提示次数不够、另有 1 条排不上（不再有单批 20 条上限）');
    else bad('缺少次数不够提示', p.confirm.note);
    if (/防风控节流：每条间隔约 1\.5–3\.5 秒/.test(p.confirm.note)) ok('确认区写明反风控节流间隔');
    else bad('确认区缺少防风控说明', p.confirm.note);
    if (p.confirm.startText === '开始分析（1 条）' && !p.confirm.startDisabled) ok('开始按钮按可用次数截断：' + p.confirm.startText);
    else bad('开始按钮不对', JSON.stringify({ t: p.confirm.startText, d: p.confirm.startDisabled }));
    await dash.eval(`document.getElementById('compCancel').click()`);
    await waitUntil(dash, `document.getElementById('compConfirm').hidden`);

    console.log('\n== 7b. 会员专享：不限次，过期体验版不算次数 ==');
    serverState.vip = { vipStatus: 1, endDate: '2026.12.25', privilegeCount: 8 };
    serverState.instances = {
      usingList: [{ encryptUserItemId: 'vip-1', itemName: '竞争力分析器', totalCount: 30, leftCount: 3, expireStr: '2026.12.25', status: 1, saleType: 12, saleTypeLabel: 'VIP专享', geekVipItem: true }],
      newList: [
        { encryptUserItemId: 'old-1', itemName: '竞争力分析器', status: 2, totalCount: 0, leftCount: 0, expireStr: '已过期', saleTypeLabel: '体验版' },
        { encryptUserItemId: 'old-2', itemName: '竞争力分析器', status: 2, totalCount: 0, leftCount: 0, expireStr: '已过期', saleTypeLabel: '体验版' }
      ],
      usedList: []
    };
    await dash.eval(`document.getElementById('btnCompetitive').click()`);
    await waitUntil(dash, `!document.getElementById('compConfirm').hidden && document.getElementById('compConfirmMeta').textContent === '本次分析 2 条 · 会员不限次'`, 10000);
    p = await readUi();
    if (/会员权益不限次（剩余 3 天）/.test(p.text)) ok('会员专享识别为不限次，显示剩余天数而非 30 次');
    else bad('会员不限次展示不对', p.text.slice(0, 250));
    if (p.summary === '会员不限次') ok('摘要显示：会员不限次');
    else bad('会员摘要不对', p.summary);
    if (/会员权益：竞争分析器不限次（剩余 3 天）/.test(p.confirm.note) && !/可用次数不够/.test(p.confirm.note)) ok('确认区只列勾选岗位，不因过期待遇截断');
    else bad('会员确认区文案不对', p.confirm.note);
    const beforeVipBatch = requests.length;
    await dash.eval(`document.getElementById('compStart').click()`);
    await waitUntil(dash, `/竞争力分析完成：成功 2 条/.test(document.getElementById('toast').textContent)`, 20000);
    const vipUses = requests.slice(beforeVipBatch).filter((r) => r.path === '/wapi/zpitem/web/competitive/use');
    if (vipUses.length === 2 && vipUses.every((r) => /encryptUserItemId=vip-1/.test(r.body))) ok('会员批量 2 条都带同一个会员实例 id');
    else bad('会员批量 use 请求不对', JSON.stringify(vipUses.map((r) => r.body)));
    await clickPick('job-1');
    await clickPick('job-2');
    await waitUntil(dash, `document.getElementById('btnCompetitive').textContent === '竞争力分析（2）'`);
    serverState.instances = { usingList: [], newList: [{ encryptUserItemId: 'ui-1', itemName: '竞争分析器', totalCount: 2, expireStr: '2026.12.31' }], usedList: [] };

    console.log('\n== 8. use 返回 600050（次数用完）：第一条失败即停止，不拉 report、不写库 ==');
    serverState.instances.newList[0].totalCount = 2;
    serverState.useCode = 600050;
    const beforeBatchFail = JSON.stringify((await readJobs()).map((j) => j.competitive || null));
    await dash.eval(`document.getElementById('btnCompetitive').click()`);
    await waitUntil(dash, `!document.getElementById('compConfirm').hidden && document.getElementById('compConfirmMeta').textContent === '本次分析 2 条 · 消耗 2 次'`, 10000);
    const beforeFail = requests.length;
    await dash.eval(`document.getElementById('compStart').click()`);
    await waitUntil(dash, `/竞争力分析完成：成功 0 条，失败 1 条（已停止）/.test(document.getElementById('toast').textContent)`, 15000);
    await sleep(400);
    p = await readUi();
    if (/竞争力分析完成：成功 0 条，失败 1 条（已停止）/.test(p.toast)) ok('toast：' + p.toast);
    else bad('停止 toast 不对', p.toast);
    if (/批量分析已停止：成功 0 条，失败 1 条（共 2 条）/.test(p.text)) ok('面板显示：批量分析已停止：成功 0 条，失败 1 条（共 2 条）');
    else bad('面板停止汇总不对', p.text.slice(0, 250));
    if (/停止原因：竞争分析器次数已用完/.test(p.text)) ok('面板写明停止原因：竞争分析器次数已用完');
    else bad('缺少停止原因', p.text.slice(0, 250));
    if (/job-1|Java开发工程师/.test(p.text)) ok('失败明细列出失败条目');
    else bad('缺少失败明细', p.text.slice(0, 250));
    const failReqs = requests.slice(beforeFail);
    const failUses = failReqs.filter((r) => r.path === '/wapi/zpitem/web/competitive/use');
    const failReports = failReqs.filter((r) => r.path === '/wapi/zpitem/web/competitive/report.json');
    if (failUses.length === 1) ok('只发了 1 次 use，没有继续跑第 2 条');
    else bad('失败后没停止后续', String(failUses.length));
    if (failReports.length === 0) ok('use 失败后不再请求 report');
    else bad('use 失败还去拉了报告');
    const afterFail = JSON.stringify((await readJobs()).map((j) => j.competitive || null));
    if (beforeBatchFail === afterFail) ok('失败批次没有改坏已落库的结果');
    else bad('失败批次改动了岗位记录', afterFail.slice(0, 200));
    if (p.btn.disabled && p.btn.text === '竞争力分析') ok('停止后勾选也重置：' + p.btn.text);
    else bad('停止后按钮状态不对', JSON.stringify(p.btn));
    await clickPick('job-1');
    await clickPick('job-2');
    await waitUntil(dash, `document.getElementById('btnCompetitive').textContent === '竞争力分析（2）'`);
    serverState.useCode = 0;

    console.log('\n== 8b. 触发风控响应（HTTP 403 验证页）：第一条即停止后续、不再请求 report ==');
    serverState.instances.newList[0].totalCount = 2;
    serverState.riskMode = '403';
    await dash.eval(`document.getElementById('btnCompetitive').click()`);
    await waitUntil(dash, `!document.getElementById('compConfirm').hidden && document.getElementById('compConfirmMeta').textContent === '本次分析 2 条 · 消耗 2 次'`, 10000);
    const beforeRisk = requests.length;
    await dash.eval(`document.getElementById('compStart').click()`);
    await waitUntil(dash, `/竞争力分析完成：成功 0 条，失败 1 条（已停止）/.test(document.getElementById('toast').textContent)`, 15000);
    await sleep(300);
    p = await readUi();
    if (/竞争力分析完成：成功 0 条，失败 1 条（已停止）/.test(p.toast)) ok('风控中止 toast：' + p.toast);
    else bad('风控停止 toast 不对', p.toast);
    if (/停止原因：BOSS 拒绝请求（HTTP 403）/.test(p.text)) ok('停止原因标明 BOSS 拒绝请求（HTTP 403）');
    else bad('缺少风控停止原因', p.text.slice(0, 300));
    const riskReqs = requests.slice(beforeRisk);
    const riskUses = riskReqs.filter((r) => r.path === '/wapi/zpitem/web/competitive/use');
    const riskReports = riskReqs.filter((r) => r.path === '/wapi/zpitem/web/competitive/report.json');
    if (riskUses.length === 1 && riskReports.length === 0) ok('风控后立刻停止：只发 1 次 use、没再拉 report');
    else bad('风控后没有立刻停止', JSON.stringify({ uses: riskUses.length, reports: riskReports.length }));
    serverState.riskMode = '';

    console.log('\n== 9. 未开通 VIP 且没有可用次数：只提示，不出确认区、不列职位 ==');
    serverState.vip = { vipStatus: 0, privilegeCount: 8 };
    serverState.instances = { usingList: [], newList: [], usedList: [] };
    await clickPick('job-2');
    await waitUntil(dash, `document.getElementById('btnCompetitive').textContent === '竞争力分析（1）'`);
    await dash.eval(`document.getElementById('btnCompetitive').click()`);
    await waitUntil(dash, `/未开通 VIP/.test(document.getElementById('compBody').innerText)`, 10000);
    await sleep(300);
    p = await readUi();
    if (p.confirm.open === false) ok('不可用时不弹确认区');
    else bad('不可用还弹了确认区');
    if (/未开通 VIP/.test(p.text)) ok('显示未开通 VIP');
    else bad('会员状态没更新', p.text.slice(0, 200));
    if (/竞争分析器：没有可用次数/.test(p.text)) ok('显示没有可用次数');
    else bad('次数提示不对', p.text.slice(0, 200));
    if (p.summary === '暂不可用' && p.rows.length === 0) ok('摘要「暂不可用」且不列职位');
    else bad('不可用状态不对', JSON.stringify({ summary: p.summary, rows: p.rows.length }));
    if (/没有可用的竞争分析器次数时无法发起分析/.test(p.text)) ok('给出处理说明');
    else bad('缺少处理说明', p.text.slice(0, 200));

    console.log('\n== 10. 没有 BOSS 标签页：明确提示 ==');
    boss.close();
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${boss.targetId}`).catch(() => {});
    await sleep(600);
    await dash.eval(`document.getElementById('compRefresh').click()`);
    await waitUntil(dash, `/没有找到 BOSS 直聘标签页/.test(document.getElementById('compBody').innerText)`, 10000);
    p = await readUi();
    if (/检测失败：没有找到 BOSS 直聘标签页/.test(p.text)) ok('提示：' + p.text.split('\n')[0].slice(0, 60));
    else bad('没给出缺标签页提示', p.text.slice(0, 200));

    console.log('\n== 11. 多个 BOSS 标签页：排在前面的旧标签页无响应时自动换页 ==');
    serverState.vip = { vipStatus: 1, endDate: '2026.12.31', privilegeCount: 10 };
    serverState.instances = {
      usingList: [],
      newList: [{ encryptUserItemId: 'ui-1', itemName: '竞争分析器', totalCount: 2, expireStr: '2026.12.31' }],
      usedList: []
    };
    const bossA = await Cdp.openPage('https://www.zhipin.com/web/geek/job');
    await sleep(700);
    const bossB = await Cdp.openPage('https://www.zhipin.com/web/geek/job');
    await sleep(1600);
    const stub = await dash.eval(`(async () => {
      window.__origSendCompCall = sendCompCall;
      window.__origInjectBoss = injectBossCompScripts;
      const tabs = bossTabsInOrder(await chrome.tabs.query({}));
      window.__staleId = tabs[0].id;
      window.__compTest = { tried: [], injected: [] };
      sendCompCall = async (tabId, step, payload) => {
        window.__compTest.tried.push(tabId);
        if (tabId === window.__staleId) return { reply: null, error: 'Could not establish connection. Receiving end does not exist.' };
        return window.__origSendCompCall(tabId, step, payload);
      };
      injectBossCompScripts = async (tabId) => {
        window.__compTest.injected.push(tabId);
        return false;
      };
      return { ids: tabs.map((t) => t.id), stale: window.__staleId };
    })()`);
    await dash.eval(`document.getElementById('compRefresh').click()`);
    await waitUntil(dash, `/VIP 已开通/.test(document.getElementById('compBody').innerText)`, 10000);
    p = await readUi();
    if (/VIP 已开通/.test(p.text) && /竞争分析器：可用\s*2\s*次/.test(p.text)) ok('自动跳过无响应的旧标签页，第二个 BOSS 标签页正常返回会员状态与次数');
    else bad('没有自动换到可用的 BOSS 标签页', p.text.slice(0, 200));
    if (p.rows.length === 1 && p.rows[0].id === 'job-2') ok('勾选列表照常展示（走的是活着的标签页）');
    else bad('勾选列表没展示', JSON.stringify(p.rows.map((r) => r.id)));
    if (p.confirm.open === false) ok('「重新检测」不会自动弹批量确认区');
    else bad('重新检测误弹了确认区');
    const tried = await dash.eval(`window.__compTest`);
    if (tried.injected.indexOf(stub.stale) >= 0 && tried.tried.indexOf(stub.stale) >= 0 && tried.tried.some((id) => id !== stub.stale)) {
      ok('确实先尝试旧标签页并补注入，再换到下一个标签页成功');
    } else bad('没有先尝试旧标签页/补注入', JSON.stringify({ stub: stub, tried: tried }));

    // 全部 BOSS 标签页都无应答：错误提示要说明尝试了几个标签页
    await dash.eval(`(() => {
      sendCompCall = async (tabId) => ({ reply: null, error: 'Could not establish connection. Receiving end does not exist.' });
      injectBossCompScripts = async () => false;
    })()`);
    await dash.eval(`document.getElementById('compRefresh').click()`);
    await waitUntil(dash, `/已尝试 2 个标签页并补注入脚本/.test(document.getElementById('compBody').innerText)`, 10000);
    p = await readUi();
    if (/检测失败：BOSS 页面没有响应（已尝试 2 个标签页并补注入脚本）/.test(p.text)) ok('全部无应答时提示：' + p.text.split('\n')[0].slice(0, 60));
    else bad('全部无应答提示不对', p.text.slice(0, 200));
    await dash.eval(`(() => { sendCompCall = window.__origSendCompCall; injectBossCompScripts = window.__origInjectBoss; })()`);
    bossA.close();
    bossB.close();

    console.log('\n== 12. 结果直观展示：统计卡 / 竞争力列 / 排序 / 筛选 / CSV / 侧栏详情 ==');
    const stat = await dash.eval(`(() => ({
      comp: document.getElementById('statComp').textContent,
      sub: document.getElementById('statCompSub').textContent,
      hasCol: !!document.querySelector('#tableWrap thead th[data-key="comp"]'),
      colLabel: (document.querySelector('#tableWrap thead th[data-key="comp"]') || {}).textContent || ''
    }))()`);
    if (stat.comp === '2' && stat.sub === '平均超过 95.75%') ok('顶部统计卡：已分析竞争力 2 条，平均超过 95.75%');
    else bad('顶部统计卡不对', JSON.stringify(stat));
    if (stat.hasCol && /竞争力/.test(stat.colLabel)) ok('表格新增可排序的「竞争力」列：' + stat.colLabel.trim());
    else bad('缺少竞争力列', JSON.stringify(stat));
    {
      const shotDir = path.join(__dirname, 'shots');
      fs.mkdirSync(shotDir, { recursive: true });
      await dash.eval(`window.scrollTo(0, 0)`);
      await sleep(300);
      const shotTop = await dash.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(shotDir, 'competitive-top.png'), Buffer.from(shotTop.data, 'base64'));
    }

    const sorted = await dash.eval(`(async () => {
      document.querySelector('#tableWrap thead th[data-key="comp"]').click();
      await new Promise((r) => setTimeout(r, 350));
      return Array.from(document.querySelectorAll('#tableWrap tbody tr[data-row]')).map((tr) => tr.dataset.row);
    })()`);
    if (sorted.length === 3 && sorted[2] === 'job-3' && sorted.indexOf('job-1') >= 0 && sorted.indexOf('job-2') >= 0) {
      ok('点「竞争力」表头排序：已分析排前，未分析沉底 → ' + sorted.join(' / '));
    } else bad('竞争力排序不对', JSON.stringify(sorted));

    const filteredRes = await dash.eval(`(async () => {
      const sel = document.getElementById('filterComp');
      const read = () => Array.from(document.querySelectorAll('#tableWrap tbody tr[data-row]')).map((tr) => tr.dataset.row);
      const wait = () => new Promise((r) => setTimeout(r, 250));
      sel.value = 'high'; sel.dispatchEvent(new Event('change')); await wait();
      const high = read();
      sel.value = 'todo'; sel.dispatchEvent(new Event('change')); await wait();
      const todo = read();
      sel.value = ''; sel.dispatchEvent(new Event('change')); await wait();
      return { high, todo, all: read() };
    })()`);
    if (filteredRes.high.length === 2 && filteredRes.high.indexOf('job-3') < 0) ok('筛选「竞争力 >90%」→ 2 条已分析岗位');
    else bad('竞争力 >90% 筛选不对', JSON.stringify(filteredRes.high));
    if (filteredRes.todo.length === 1 && filteredRes.todo[0] === 'job-3') ok('筛选「未分析竞争力」→ 仅 job-3');
    else bad('未分析筛选不对', JSON.stringify(filteredRes.todo));
    if (filteredRes.all.length === 3) ok('清空筛选恢复全部 3 条');
    else bad('清空筛选后条数不对', JSON.stringify(filteredRes.all));

    const csv = await dash.eval(`toCsv(sortedJobs())`);
    if (/竞争力超过百分比/.test(csv) && /"95\.75%"/.test(csv) && /简历匹配度 超过 15\.9%/.test(csv) && /竞争力各维度/.test(csv)) {
      ok('CSV 导出包含竞争力列（排名/总人数/超过百分比/各维度/时间）');
    } else bad('CSV 缺少竞争力字段', String(csv).slice(0, 300));

    const detail = await Cdp.openPage(`chrome-extension://${EXT}/panel.html`);
    await sleep(1300);
    const panelHasFn = await detail.eval(`typeof renderDetail === 'function' && typeof Competitive === 'object'`);
    if (panelHasFn) {
      await detail.eval(`(() => { renderDetail(${JSON.stringify(j1)}); return true; })()`);
      await sleep(250);
      const detailInfo = await detail.eval(`(() => {
        const sec = document.querySelector('#detailBody .comp-sec');
        if (!sec) return { found: false };
        return {
          found: true,
          head: sec.querySelector('.comp-head').innerText.replace(/\\s+/g, ' ').trim(),
          dims: Array.from(sec.querySelectorAll('.comp-dim')).map((d) => d.innerText.replace(/\\s+/g, ' ').trim()),
          note: sec.querySelector('.comp-time').innerText
        };
      })()`);
      if (detailInfo.found && /超过 95\.75% 竞争者/.test(detailInfo.head)) ok('侧栏详情显示竞争力综合结果：' + detailInfo.head);
      else bad('侧栏详情缺少竞争力块', JSON.stringify(detailInfo));
      if (detailInfo.dims && detailInfo.dims.length === 5 && /简历匹配度/.test(detailInfo.dims[0]) && /超过 15\.9%/.test(detailInfo.dims[0])) {
        ok('侧栏详情显示 5 个维度条形：' + detailInfo.dims.join(' | '));
      } else bad('侧栏详情维度不对', JSON.stringify(detailInfo.dims));
      {
        await detail.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 900, deviceScaleFactor: 1, mobile: false });
        await sleep(300);
        const shotDetail = await detail.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, 'shots', 'competitive-detail.png'), Buffer.from(shotDetail.data, 'base64'));
      }
    } else {
      bad('侧栏页面未加载 competitive.js 或 renderDetail 不可用', String(panelHasFn));
    }
    detail.close();

    const errs = await dash.eval(`window.__errs || 0`);
    if (!errs) ok('数据页无运行时异常');
    else bad('数据页有运行时异常', String(errs));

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
