#!/usr/bin/env node
/**
 * dev/e2e-time-filter.js — 数据页「时间查询」端到端验证
 *
 * 覆盖：面板开合、按字段（首次发现 / 上次确认在招 / 下架发现）查询、
 * 预设档位（今天 / 近3天 / 近7天 / 近30天）、自定义起止与填反自动摆正、
 * 与地区筛选叠加取交集、默认隐藏已下架与「下架发现」自动放行的联动、
 * 再点档位取消、清空与清除筛选复位。
 *
 * 跑法：node dev/e2e-time-filter.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9438;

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

const base = {
  salary: '20-30K',
  salaryStatus: 'ok',
  salaryMin: 20,
  salaryMax: 30,
  experience: '3-5年',
  education: '本科',
  skills: ['Java'],
  description: '负责后端开发，熟悉 Java'
};

const DAY = 24 * 60 * 60 * 1000;
const now = new Date();
const todayNoon = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0).getTime();
const at = (daysAgo, hour = 12) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, 0, 0).getTime();
const iso = (daysAgo, hour = 12) => new Date(at(daysAgo, hour)).toISOString();
const dayText = (daysAgo) => {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const JOBS = [
  Object.assign({}, base, {
    id: 'tf-1', title: 'A 今天首次发现', company: '甲公司', location: '深圳·南山区',
    crawlTime: iso(0, 9), aliveAt: at(1), updateTime: String(todayNoon)
  }),
  Object.assign({}, base, {
    id: 'tf-2', title: 'B 两天前首次发现', company: '乙公司', location: '成都',
    crawlTime: iso(2), aliveAt: at(0, 8), updateTime: String(todayNoon)
  }),
  Object.assign({}, base, {
    id: 'tf-3', title: 'C 十天前首次发现(已下架)', company: '丙公司', location: '深圳·南山区',
    crawlTime: iso(10), aliveAt: at(5), closedAt: at(1), updateTime: String(todayNoon)
  }),
  Object.assign({}, base, {
    id: 'tf-4', title: 'D 四十天前首次发现', company: '丁公司', location: '成都',
    crawlTime: iso(40), aliveAt: at(15), updateTime: String(todayNoon)
  })
];

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-time-' + Date.now());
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
    info('已写入 4 条岗位：A 今天 / B 2天前 / C 10天前(已下架) / D 40天前');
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
          const btn = document.getElementById('timeBtn');
          const panel = document.getElementById('timePanel');
          return {
            btnText: document.getElementById('timeBtnText').textContent,
            btnOn: btn.classList.contains('on'),
            panelHidden: panel.hidden,
            field: document.getElementById('timeField').value,
            offline: document.getElementById('filterOffline').value,
            presets: Array.from(document.querySelectorAll('#timePresets .time-chip.on')).map((x) => x.dataset.range),
            from: document.getElementById('timeFrom').value,
            to: document.getElementById('timeTo').value,
            hint: document.getElementById('timeHint').textContent,
            rows: Array.from(document.querySelectorAll('#tableWrap tbody tr')).map((tr) => tr.querySelector('td.title').textContent.trim()),
            note: document.getElementById('previewNote').textContent,
            resetVisible: !document.getElementById('filterReset').hidden
          };
        },
        togglePanel: () => document.getElementById('timeBtn').click(),
        setField: (v) => {
          const sel = document.getElementById('timeField');
          sel.value = v;
          sel.dispatchEvent(new Event('change'));
        },
        pickRange: (r) => {
          const b = document.querySelector('#timePresets [data-range="' + r + '"]');
          if (!b) return false;
          b.click();
          return true;
        },
        setFrom: (v) => {
          const el = document.getElementById('timeFrom');
          el.value = v;
          el.dispatchEvent(new Event('change'));
        },
        setTo: (v) => {
          const el = document.getElementById('timeTo');
          el.value = v;
          el.dispatchEvent(new Event('change'));
        },
        clearTime: () => document.getElementById('timeClear').click(),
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

    console.log('\n== 1. 初始状态与面板开合 ==');
    let s = await dash.eval('window.__c.state()');
    if (s.btnText === '全部时间' && !s.btnOn && s.panelHidden) ok('默认：全部时间，面板收起');
    else bad('初始状态不对', JSON.stringify(s));
    if (s.rows.length === 3) ok('默认列表 3 条（已下架 C 默认隐藏）');
    else bad('默认列表不对', JSON.stringify(s.rows));
    await dash.eval('window.__c.togglePanel()');
    s = await dash.eval('window.__c.state()');
    if (!s.panelHidden) ok('点按钮展开时间面板');
    else bad('面板没展开');
    if (s.field === 'crawlTime') ok('默认字段=首次发现时间');
    else bad('默认字段不对', s.field);

    console.log('\n== 2. 首次发现 + 预设档位 ==');
    await dash.eval("window.__c.pickRange('today')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('A 今天首次发现') !== -1) ok('今天：只剩 A');
    else bad('今天筛选不对', JSON.stringify(s.rows));
    if (s.btnText === '今天' && s.btnOn) ok('按钮显示「今天」并高亮');
    else bad('按钮文案不对', s.btnText);
    if (s.note.indexOf('首次发现：今天') !== -1) ok('筛选说明含「首次发现：今天」');
    else bad('筛选说明不对', s.note);
    if (s.resetVisible) ok('「清除筛选」按钮出现');
    else bad('清除筛选没出现');

    await dash.eval("window.__c.pickRange('3d')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 2 && s.rows.some((x) => x.indexOf('A ') === 0) && s.rows.some((x) => x.indexOf('B ') === 0)) ok('近3天：A + B');
    else bad('近3天筛选不对', JSON.stringify(s.rows));

    await dash.eval("window.__c.pickRange('7d')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 2 && s.presets.join() === '7d') ok('近7天：A + B，档位高亮=7d');
    else bad('近7天不对', JSON.stringify({ rows: s.rows, presets: s.presets }));

    await dash.eval("window.__c.pickRange('30d')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 2 && s.rows.some((x) => x.indexOf('D ') === 0)) bad('40 天前不该出现', JSON.stringify(s.rows));
    else if (s.rows.length === 2 && s.note.indexOf('已隐藏 1 条已下架') !== -1) ok('近30天：A + B（C 已下架仍默认隐藏），D 不在范围');
    else bad('近30天不对', JSON.stringify({ rows: s.rows, note: s.note }));

    console.log('\n== 3. 再点同一档位取消 ==');
    await dash.eval("window.__c.pickRange('30d')");
    s = await dash.eval('window.__c.state()');
    if (s.btnText === '全部时间' && s.rows.length === 3 && !s.resetVisible) ok('再点近30天：恢复全部时间、3 条可见');
    else bad('取消档位不对', JSON.stringify(s));

    console.log('\n== 4. 切换到「上次确认在招」 ==');
    await dash.eval("window.__c.setField('aliveAt')");
    await dash.eval("window.__c.pickRange('today')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('B ') === 0) ok('aliveAt 今天：只剩 B');
    else bad('aliveAt 今天不对', JSON.stringify(s.rows));
    if (s.note.indexOf('上次确认在招：今天') !== -1) ok('筛选说明含「上次确认在招：今天」');
    else bad('筛选说明不对', s.note);
    await dash.eval("window.__c.pickRange('3d')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 2 && s.rows.some((x) => x.indexOf('A ') === 0) && s.rows.some((x) => x.indexOf('B ') === 0)) ok('aliveAt 近3天：A(昨天) + B(今天)');
    else bad('aliveAt 近3天不对', JSON.stringify(s.rows));

    console.log('\n== 5. 「下架发现」自动放行已下架，切走恢复 ==');
    await dash.eval("window.__c.setField('closedAt')");
    await dash.eval("window.__c.pickRange('7d')");
    s = await dash.eval('window.__c.state()');
    if (s.offline === 'all') ok('选下架发现 + 范围：下架筛选自动切到「全部（含已下架）」');
    else bad('下架筛选没自动放开', s.offline);
    if (s.rows.length === 1 && s.rows[0].indexOf('C ') !== -1) ok('closedAt 近7天：只剩已下架的 C');
    else bad('closedAt 近7天不对', JSON.stringify(s.rows));
    await dash.eval("window.__c.setField('crawlTime')");
    s = await dash.eval('window.__c.state()');
    if (s.offline === '') ok('切回首次发现：下架筛选恢复默认「隐藏已下架」');
    else bad('下架筛选没恢复', s.offline);
    if (s.rows.length === 2) ok('首次发现近7天：A + B，C 重新隐藏');
    else bad('切回后列表不对', JSON.stringify(s.rows));

    console.log('\n== 6. 自定义起止日期 ==');
    await dash.eval(`window.__c.setFrom(${JSON.stringify(dayText(2))})`);
    await dash.eval(`window.__c.setTo(${JSON.stringify(dayText(1))})`);
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('B ') === 0) ok('自定义 2天前~1天前（首次发现）：只剩 B');
    else bad('自定义范围不对', JSON.stringify(s.rows));
    if (s.presets.length === 0) ok('自定义时快捷档位不再高亮');
    else bad('快捷档位还亮着', JSON.stringify(s.presets));
    if (s.btnText.indexOf('~') !== -1) ok('按钮显示自定义区间：' + s.btnText);
    else bad('按钮没显示区间', s.btnText);

    // 填反：起=昨天，止=2天前 → 自动摆正成 2天前~昨天，仍只命中 B
    await dash.eval(`window.__c.setFrom(${JSON.stringify(dayText(1))})`);
    await dash.eval(`window.__c.setTo(${JSON.stringify(dayText(2))})`);
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('B ') === 0) ok('起止填反自动摆正：仍命中 B');
    else bad('填反没摆正', JSON.stringify(s.rows));
    if (s.hint.indexOf('填反') !== -1) ok('提示行说明起止填反');
    else bad('提示行没说明', s.hint);

    // 只填起始：从 5 天前起，B(2天前) 命中，A(今天) 也命中
    await dash.eval(`window.__c.setTo('')`);
    await dash.eval(`window.__c.setFrom(${JSON.stringify(dayText(5))})`);
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 2 && s.btnText.indexOf('起') !== -1) ok('只填起：B + A，按钮显示「起」');
    else bad('只填起不对', JSON.stringify({ rows: s.rows, btn: s.btnText }));

    console.log('\n== 7. 与地区叠加 + 清空/复位 ==');
    await dash.eval("window.__c.setField('closedAt')");
    await dash.eval("window.__c.clickArea('南山区')");
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].indexOf('C ') === 0) ok('时间(closedAt) + 地区(南山区) 取交集：只剩 C');
    else bad('叠加筛选不对', JSON.stringify(s.rows));
    if (s.note.indexOf('地区') !== -1 || s.note.indexOf('南山区') !== -1) ok('筛选说明同时列出地区与时间');
    else bad('筛选说明没同时列出', s.note);

    await dash.eval('window.__c.clearTime()');
    s = await dash.eval('window.__c.state()');
    if (s.btnText === '全部时间' && s.field === 'closedAt' && s.rows.length === 1 && s.rows[0].indexOf('A ') === 0) ok('清空时间：保留字段选择，只按地区南山区筛出 A，C 重新隐藏');
    else bad('清空时间不对', JSON.stringify(s));

    await dash.eval('window.__c.reset()');
    s = await dash.eval('window.__c.state()');
    if (s.btnText === '全部时间' && s.field === 'crawlTime' && s.offline === '' && s.rows.length === 3 && !s.resetVisible) ok('清除筛选：时间/字段/下架全部复位');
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
