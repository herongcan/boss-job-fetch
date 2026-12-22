#!/usr/bin/env node
/**
 * dev/e2e-salary-filter.js — 数据页「薪资筛选」端到端验证
 *
 * 覆盖：面板开合与互斥、快捷档位（含再点取消）、自定义最低/最高（只填一头、填反摆正）、
 * 交集口径（15-25K 命中 20-30K、面议/异常不参与）、与地区筛选叠加、
 * 清空与清除筛选复位。
 *
 * 跑法：node dev/e2e-salary-filter.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9439;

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

const now = Date.now();
const base = {
  company: '甲公司',
  location: '深圳·南山区',
  experience: '3-5年',
  education: '本科',
  skills: ['Java'],
  description: '负责后端开发，熟悉 Java',
  crawlTime: new Date(now - 3 * 86400000).toISOString(),
  aliveAt: now - 86400000,
  updateTime: String(now)
};

const JOBS = [
  Object.assign({}, base, { id: 'sf-1', title: 'A 22-28K', salary: '22-28K·14薪' }),
  Object.assign({}, base, { id: 'sf-2', title: 'B 10-15K', company: '乙公司', location: '成都', salary: '10-15K' }),
  Object.assign({}, base, { id: 'sf-3', title: 'C 40-60K', company: '丙公司', salary: '40-60K' }),
  Object.assign({}, base, { id: 'sf-4', title: 'D 面议', company: '丁公司', location: '成都', salary: '面议' }),
  Object.assign({}, base, { id: 'sf-5', title: 'E 薪资异常', company: '戊公司', location: '成都', salary: '薪资福利好' })
];

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-salary-' + Date.now());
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

    let sw = null;
    for (let i = 0; i < 15 && !sw; i++) {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      sw = list.find((t) => t.type === 'service_worker' && t.url.includes(EXT));
      if (!sw) await sleep(400);
    }
    if (sw) ok('service worker 已启动');
    else bad('找不到 service worker');

    const seed = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    await seed.eval(`(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({ jobs: ${JSON.stringify(JOBS)} });
      return true;
    })()`);
    info('已写入 5 条岗位：A 22-28K / B 10-15K / C 40-60K / D 面议 / E 异常');
    seed.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed.targetId}`);
    await sleep(500);

    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);
    await dash.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    await dash.eval(`(() => {
      window.__errs = 0;
      addEventListener('error', () => { window.__errs++; });
      window.__c = {
        state: () => {
          const btn = document.getElementById('salaryBtn');
          const panel = document.getElementById('salaryPanel');
          return {
            btnText: document.getElementById('salaryBtnText').textContent,
            btnOn: btn.classList.contains('on'),
            panelHidden: panel.hidden,
            timePanelHidden: document.getElementById('timePanel').hidden,
            from: document.getElementById('salaryFrom').value,
            to: document.getElementById('salaryTo').value,
            presets: Array.from(document.querySelectorAll('#salaryPresets .time-chip.on')).map((x) => x.dataset.salary),
            hint: document.getElementById('salaryHint').textContent,
            rows: Array.from(document.querySelectorAll('#tableWrap tbody tr')).map((tr) => tr.querySelector('td.title').textContent.trim()),
            note: document.getElementById('previewNote').textContent,
            empty: document.querySelector('#tableWrap .empty') ? document.querySelector('#tableWrap .empty').textContent : '',
            resetVisible: !document.getElementById('filterReset').hidden
          };
        },
        togglePanel: () => document.getElementById('salaryBtn').click(),
        toggleTime: () => document.getElementById('timeBtn').click(),
        pick: (key) => {
          const b = document.querySelector('#salaryPresets [data-salary="' + key + '"]');
          if (!b) return false;
          b.click();
          return true;
        },
        setFrom: (v) => {
          const el = document.getElementById('salaryFrom');
          el.value = v;
          el.dispatchEvent(new Event('change'));
        },
        setTo: (v) => {
          const el = document.getElementById('salaryTo');
          el.value = v;
          el.dispatchEvent(new Event('change'));
        },
        clearSalary: () => document.getElementById('salaryClear').click(),
        clickArea: (name) => {
          if (document.getElementById('areaPanel').hidden) document.getElementById('areaBtn').click();
          const b = Array.from(document.querySelectorAll('#areaList [data-area]')).find((x) => x.dataset.area === name);
          if (!b) return false;
          b.click();
          return true;
        },
        reset: () => document.getElementById('filterReset').click()
      };
    })()`);

    console.log('\n== 1. 初始状态与面板开合/互斥 ==');
    let s = await dash.eval('window.__c.state()');
    if (s.btnText === '全部薪资' && !s.btnOn && s.panelHidden) ok('默认：全部薪资，面板收起');
    else bad('初始状态不对', JSON.stringify(s));
    if (s.rows.length === 5) ok('默认列表 5 条（含面议/异常）');
    else bad('默认列表不对', JSON.stringify(s.rows));
    await dash.eval('window.__c.togglePanel()');
    s = await dash.eval('window.__c.state()');
    if (!s.panelHidden) ok('点按钮展开薪资面板');
    else bad('面板没展开');
    await dash.eval('window.__c.toggleTime()');
    s = await dash.eval('window.__c.state()');
    if (s.panelHidden && !s.timePanelHidden) ok('打开时间面板时薪资面板自动收起（互斥）');
    else bad('面板互斥不对', JSON.stringify({ salary: s.panelHidden, time: s.timePanelHidden }));
    await dash.eval('window.__c.togglePanel()');
    s = await dash.eval('window.__c.state()');
    if (!s.panelHidden && s.timePanelHidden) ok('再开薪资面板，时间面板自动收起');
    else bad('面板互斥反向不对', JSON.stringify({ salary: s.panelHidden, time: s.timePanelHidden }));

    console.log('\n== 2. 快捷档位 ==');
    await dash.eval("window.__c.pick('20-30')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('A ') === 0) ok('20-30K：只剩 A（面议/异常不参与）');
    else bad('20-30K 不对', JSON.stringify(s.rows));
    if (s.from === '20' && s.to === '30' && s.presets.join() === '20-30') ok('输入框与档位高亮同步');
    else bad('输入/高亮不对', JSON.stringify({ from: s.from, to: s.to, presets: s.presets }));
    if (s.btnText === '20-30K' && s.btnOn) ok('按钮显示「20-30K」并高亮');
    else bad('按钮文案不对', s.btnText);
    if (s.note.indexOf('薪资：20-30K') !== -1 && s.resetVisible) ok('筛选说明含「薪资：20-30K」且出现清除筛选');
    else bad('筛选说明/重置不对', JSON.stringify({ note: s.note, reset: s.resetVisible }));

    await dash.eval("window.__c.pick('10-20')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('B ') === 0) ok('10-20K：只剩 B（10-15K 有交集命中）');
    else bad('10-20K 不对', JSON.stringify(s.rows));

    await dash.eval("window.__c.pick('30-50')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('C ') === 0) ok('30-50K：只剩 C（40-60K 有交集命中，A 不命中）');
    else bad('30-50K 不对', JSON.stringify(s.rows));

    await dash.eval("window.__c.pick('gt50')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('C ') === 0 && s.btnText === '50K以上') ok('50K以上：C，按钮显示「50K以上」');
    else bad('50K以上不对', JSON.stringify({ rows: s.rows, btn: s.btnText }));

    await dash.eval("window.__c.pick('lt10')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 0 && s.empty.indexOf('没有匹配的岗位') !== -1) ok('10K以下：空状态提示正常');
    else bad('10K以下空状态不对', JSON.stringify({ rows: s.rows, empty: s.empty }));

    await dash.eval("window.__c.pick('lt10')");
    s = await dash.eval('window.__c.state()');
    if (s.btnText === '全部薪资' && s.rows.length === 5 && !s.resetVisible && s.from === '' && s.to === '') ok('再点同一档位取消：恢复 5 条');
    else bad('再点取消不对', JSON.stringify(s));

    console.log('\n== 3. 自定义最低 / 最高 ==');
    await dash.eval("window.__c.setFrom('20')");
    await dash.eval("window.__c.setTo('25')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('A ') === 0) ok('自定义 20-25K：只剩 A');
    else bad('自定义 20-25K 不对', JSON.stringify(s.rows));
    if (s.btnText === '20-25K' && s.presets.length === 0) ok('按钮显示 20-25K，快捷档位不高亮');
    else bad('自定义文案/高亮不对', JSON.stringify({ btn: s.btnText, presets: s.presets }));

    // 填反：最低填 30、最高填 10 → 自动摆正为 10-30K，命中 A(22-28) 与 B(10-15)
    await dash.eval("window.__c.setFrom('30')");
    await dash.eval("window.__c.setTo('10')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 2 && s.rows.some((x) => x.indexOf('A ') === 0) && s.rows.some((x) => x.indexOf('B ') === 0)) ok('填反自动摆正：10-30K 命中 A + B');
    else bad('填反没摆正', JSON.stringify(s.rows));
    if (s.btnText === '10-30K' && s.hint.indexOf('填反') !== -1) ok('按钮按摆正后显示，提示行说明填反');
    else bad('摆正文案不对', JSON.stringify({ btn: s.btnText, hint: s.hint }));

    // 只填最低
    await dash.eval("window.__c.setTo('')");
    await dash.eval("window.__c.setFrom('20')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 2 && s.rows.some((x) => x.indexOf('A ') === 0) && s.rows.some((x) => x.indexOf('C ') === 0) && s.btnText === '20K以上') ok('只填最低 20K：A + C，按钮显示「20K以上」');
    else bad('只填最低不对', JSON.stringify({ rows: s.rows, btn: s.btnText }));

    // 只填最高
    await dash.eval("window.__c.setFrom('')");
    await dash.eval("window.__c.setTo('15')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('B ') === 0 && s.btnText === '15K以下') ok('只填最高 15K：B，按钮显示「15K以下」');
    else bad('只填最高不对', JSON.stringify({ rows: s.rows, btn: s.btnText }));

    console.log('\n== 4. 与地区叠加 + 清空/复位 ==');
    await dash.eval("window.__c.clearSalary()");
    await dash.eval("window.__c.pick('20-30')");
    await dash.eval("window.__c.clickArea('南山区')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('A ') === 0) ok('薪资 20-30K + 地区 南山区 取交集：A');
    else bad('叠加筛选不对', JSON.stringify(s.rows));
    if (s.note.indexOf('薪资：20-30K') !== -1 && (s.note.indexOf('地区') !== -1 || s.note.indexOf('南山区') !== -1)) ok('筛选说明同时列出薪资与地区');
    else bad('筛选说明没同时列出', s.note);

    await dash.eval('window.__c.clearSalary()');
    s = await dash.eval('window.__c.state()');
    if (s.btnText === '全部薪资' && s.rows.length === 2 && s.rows.some((x) => x.indexOf('A ') === 0) && s.rows.some((x) => x.indexOf('C ') === 0)) ok('清空薪资：保留地区南山区（A + C）');
    else bad('清空薪资不对', JSON.stringify({ btn: s.btnText, rows: s.rows }));

    await dash.eval("window.__c.pick('10-20')");
    await dash.eval('window.__c.reset()');
    s = await dash.eval('window.__c.state()');
    if (s.btnText === '全部薪资' && s.from === '' && s.to === '' && s.rows.length === 5 && !s.resetVisible) ok('清除筛选：薪资/输入框/地区全部复位');
    else bad('清除筛选复位不对', JSON.stringify(s));

    if (await dash.eval('window.__errs') === 0) ok('页面无 JS 报错');
    else bad('页面有 JS 报错');

    console.log('\n' + (fails ? 'FAILED ' + fails : 'ALL PASS'));
    process.exit(fails ? 1 : 0);
  } catch (err) {
    console.error('异常：', err && err.stack || err);
    process.exit(1);
  }
})();
