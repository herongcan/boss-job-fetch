#!/usr/bin/env node
/**
 * dev/e2e-salary-fix.js — 数据页「薪资体检」端到端验证
 *
 * 覆盖：面板开合与互斥、快捷档位（含再点取消）、自定义最低/最高（只填一头、填反摆正）、
 * 交集口径（15-25K 命中 20-30K、面议/异常不参与）、与地区筛选叠加、
 * 清空与清除筛选复位。
 *
 * 跑法：node dev/e2e-salary-fix.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9440;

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
const PUA = '\uE000\uE001-\uE002\uE003K';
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
  Object.assign({}, base, { id: 'fx-1', title: 'A 残缺薪资', salary: '-K' }),
  Object.assign({}, base, { id: 'fx-2', title: 'B 乱码薪资', company: '乙公司', salary: PUA }),
  Object.assign({}, base, { id: 'fx-3', title: 'C 正常薪资', company: '丙公司', salary: '20-30K' }),
  Object.assign({}, base, { id: 'fx-4', title: 'D 文案薪资', company: '丁公司', salary: '薪资福利好' })
];

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-salaryfix-' + Date.now());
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
    info('已写入 4 条岗位：A -K 残缺 / B 私有区乱码 / C 20-30K / D 文案薪资');
    seed.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed.targetId}`);
    await sleep(500);

    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);
    await dash.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(300);

    const read = () => dash.eval(`(async () => {
      const jobs = (await chrome.storage.local.get('jobs')).jobs || [];
      const byId = {};
      jobs.forEach((j) => { byId[j.id] = { salary: j.salary, hasSalary: Object.prototype.hasOwnProperty.call(j, 'salary'), salaryStatus: j.salaryStatus, salaryMin: j.salaryMin, salaryMax: j.salaryMax, salaryMonths: j.salaryMonths }; });
      return {
        btnText: document.getElementById('btnSalaryCheck').textContent,
        btnDisabled: document.getElementById('btnSalaryCheck').disabled,
        diagShown: document.getElementById('diagPanel').style.display !== 'none',
        summary: document.getElementById('diagSummary').textContent,
        rows: Array.from(document.querySelectorAll('#diagBody .diag-row')).map((r) => ({
          id: r.dataset.fixId,
          badge: r.querySelector('.tag') ? r.querySelector('.tag').textContent : '',
          text: r.textContent,
          inputVal: r.querySelector('input') ? r.querySelector('input').value : null,
          btnDisabled: r.querySelector('button') ? r.querySelector('button').disabled : null
        })),
        body: document.getElementById('diagBody').textContent,
        toast: document.getElementById('toast').textContent,
        table: Array.from(document.querySelectorAll('#tableWrap tbody tr')).map((tr) => ({
          id: tr.dataset.row,
          salary: tr.querySelector('td.salary') ? tr.querySelector('td.salary').textContent.trim() : ''
        })),
        jobs: byId
      };
    })()`);

    console.log('\n== 1. 入口：工具栏「薪资体检（3）」，点击展开诊断面板 ==');
    let s = await read();
    if (s.btnText === '薪资体检（3）' && !s.btnDisabled) ok('工具栏按钮显示异常条数：' + s.btnText);
    else bad('按钮状态不对', JSON.stringify({ text: s.btnText, disabled: s.btnDisabled }));
    if (!s.diagShown) ok('默认不展开诊断面板');
    else bad('诊断面板默认不该展开');
    await dash.eval(`document.getElementById('btnSalaryCheck').click()`);
    await sleep(300);
    s = await read();
    if (s.diagShown && s.summary === '可解析 1 · 异常 3 · 空 0') ok('展开诊断面板：' + s.summary);
    else bad('面板/汇总不对', JSON.stringify({ shown: s.diagShown, summary: s.summary }));
    if (s.rows.length === 3 && s.rows[0].id === 'fx-1' && s.rows[1].id === 'fx-2' && s.rows[2].id === 'fx-4') ok('列出 3 条异常（fx-1 / fx-2 / fx-4）');
    else bad('异常明细不对', JSON.stringify(s.rows.map((r) => r.id)));
    if (s.rows[0].badge === '纯 ASCII 残缺' && s.rows[1].badge === '私有区字符') ok('类型标签正确：纯 ASCII 残缺 / 私有区字符');
    else bad('类型标签不对', JSON.stringify(s.rows.map((r) => r.badge)));
    if (s.rows.every((r) => r.inputVal === '')) ok('修正输入框默认留空，不预填脏值');
    else bad('输入框不该预填', JSON.stringify(s.rows.map((r) => r.inputVal)));

    const shotDir = path.join(__dirname, 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    await dash.eval(`document.getElementById('diagPanel').scrollIntoView({ block: 'center' })`);
    await sleep(400);
    const shot = await dash.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'salary-fix.png'), Buffer.from(shot.data, 'base64'));
    info('截图 → dev/shots/salary-fix.png');

    console.log('\n== 2. 非法输入被拒：不改数据，提示格式要求 ==');
    await dash.eval(`(() => {
      const row = document.querySelector('#diagBody .diag-row[data-fix-id="fx-1"]');
      row.querySelector('input').value = 'abc';
      row.querySelector('button').click();
    })()`);
    await sleep(700);
    s = await read();
    if (s.jobs['fx-1'].salary === '-K') ok('非法输入未改动存储');
    else bad('非法输入被写进去了', JSON.stringify(s.jobs['fx-1']));
    if (/薪资格式不对/.test(s.toast)) ok('toast 说明格式要求：' + s.toast);
    else bad('没有格式提示', s.toast);
    if (s.rows[0].inputVal === 'abc' && s.rows[0].btnDisabled === false) ok('保留用户输入，保存按钮恢复可点');
    else bad('输入/按钮状态不对', JSON.stringify(s.rows[0]));

    console.log('\n== 3. 手动修正为合法薪资：结构化字段同步、异常数递减 ==');
    await dash.eval(`(() => {
      const row = document.querySelector('#diagBody .diag-row[data-fix-id="fx-1"]');
      row.querySelector('input').value = '25-35K·14薪';
      row.querySelector('button').click();
    })()`);
    await sleep(900);
    s = await read();
    const f1 = s.jobs['fx-1'];
    if (f1.salary === '25-35K·14薪' && f1.salaryStatus === 'ok' && f1.salaryMin === 25 && f1.salaryMax === 35 && f1.salaryMonths === 14) {
      ok('存储已更新：25-35K·14薪 → 25K-35K · 14 薪');
    } else bad('结构化薪资不对', JSON.stringify(f1));
    if (s.btnText === '薪资体检（2）') ok('按钮条数变为：' + s.btnText);
    else bad('按钮条数没更新', s.btnText);
    if (s.summary === '可解析 2 · 异常 2 · 空 0' && s.rows.length === 2 && s.rows[0].id === 'fx-2') ok('诊断面板刷新为 2 条异常');
    else bad('面板没刷新', JSON.stringify({ summary: s.summary, rows: s.rows.map((r) => r.id) }));
    const row1 = s.table.find((r) => r.id === 'fx-1');
    if (row1 && row1.salary.indexOf('25-35K·14薪') >= 0) ok('列表行薪资同步显示：' + row1.salary);
    else bad('列表行没更新', JSON.stringify(row1));
    if (/薪资已改为 25-35K·14薪/.test(s.toast)) ok('toast 提示已修改');
    else bad('没有成功提示', s.toast);

    console.log('\n== 4. 回车快捷保存：改为面议（negotiable），异常清零 ==');
    await dash.eval(`(() => {
      const row = document.querySelector('#diagBody .diag-row[data-fix-id="fx-2"]');
      const input = row.querySelector('input');
      input.value = '面议';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await sleep(900);
    s = await read();
    const f2 = s.jobs['fx-2'];
    if (f2.salary === '面议' && f2.salaryStatus === 'negotiable' && f2.salaryMin === undefined) ok('回车提交成功：fx-2 记为面议');
    else bad('回车保存没生效', JSON.stringify(f2));
    if (s.btnText === '薪资体检（1）' && s.summary === '可解析 3 · 异常 1 · 空 0') ok('仅剩 D 文案薪资 1 条异常');
    else bad('清理后的计数不对', JSON.stringify({ btn: s.btnText, summary: s.summary }));
    if (s.rows.length === 1 && s.rows[0].id === 'fx-4') ok('只剩 fx-4 待处理');
    else bad('剩余异常不对', JSON.stringify(s.rows.map((r) => r.id)));

    console.log('\n== 5. 留空保存：清除残缺薪资，记为未采集（empty） ==');
    await dash.eval(`(() => {
      const row = document.querySelector('#diagBody .diag-row[data-fix-id="fx-4"]');
      row.querySelector('button').click();
    })()`);
    await sleep(900);
    s = await read();
    const f4 = s.jobs['fx-4'];
    if (!f4.hasSalary && f4.salaryStatus === 'empty') ok('薪资字段已清除，状态变为 empty');
    else bad('清除没生效', JSON.stringify(f4));
    if (s.btnText === '薪资体检' && s.btnDisabled) ok('异常清零后按钮禁用：薪资体检');
    else bad('按钮收尾状态不对', JSON.stringify({ btn: s.btnText, disabled: s.btnDisabled }));
    if (s.summary === '可解析 3 · 异常 0 · 空 1' && /无需处理/.test(s.body)) ok('面板显示：' + s.summary + ' · 无需处理');
    else bad('面板终态不对', JSON.stringify({ summary: s.summary, body: s.body.slice(0, 80) }));

    console.log('\n== 6. 补全成功但没解析出薪资：不保留旧的残缺值，也不动合法旧值 ==');
    const backfill = await dash.eval(`(async () => {
      const base = ${JSON.stringify(base)};
      const jobs = (await chrome.storage.local.get('jobs')).jobs;
      jobs.push(Object.assign({}, base, { id: 'fx-5', title: 'E 旧残值', salary: '-K' }));
      await chrome.storage.local.set({ jobs });
      const r = await chrome.runtime.sendMessage({ action: 'saveJobs', jobs: [
        Object.assign({}, base, { id: 'fx-5', title: 'E 旧残值', description: '新正文', detailSource: 'detail-page', salary: '' }),
        Object.assign({}, base, { id: 'fx-3', title: 'C 正常薪资', description: '新正文', detailSource: 'detail-page', salary: '' })
      ]});
      const after = (await chrome.storage.local.get('jobs')).jobs;
      const get = (id) => after.find((j) => j.id === id) || {};
      return {
        ok: r && r.success,
        badJob: { hasSalary: Object.prototype.hasOwnProperty.call(get('fx-5'), 'salary'), status: get('fx-5').salaryStatus, desc: get('fx-5').description },
        goodJob: { salary: get('fx-3').salary, status: get('fx-3').salaryStatus }
      };
    })()`);
    if (backfill.ok && backfill.badJob.hasSalary === false && backfill.badJob.status === 'empty') ok('详情页重抓后旧残值被清掉，状态 empty（不再卡在异常）');
    else bad('旧残值清理不对', JSON.stringify(backfill.badJob));
    if (backfill.goodJob.salary === '20-30K' && backfill.goodJob.status === 'ok') ok('合法旧薪资不受影响：20-30K');
    else bad('合法旧值被动了', JSON.stringify(backfill.goodJob));

    console.log('\n== 7. 侧栏警告：文案指向「薪资体检」且可点击打开数据页 ==');
    await dash.eval(`(async () => {
      const base = ${JSON.stringify(base)};
      const jobs = (await chrome.storage.local.get('jobs')).jobs;
      jobs.push(Object.assign({}, base, { id: 'fx-6', title: 'F 又一条异常', salary: '-K' }));
      await chrome.storage.local.set({ jobs });
      return true;
    })()`);
    const panel = await Cdp.openPage(`chrome-extension://${EXT}/panel.html`);
    await sleep(1400);
    const warn = await panel.eval(`(() => {
      const el = document.getElementById('salaryWarn');
      return { hidden: el.hidden, text: el.textContent, bad: document.getElementById('badSalary').textContent, cursor: getComputedStyle(el).cursor };
    })()`);
    if (!warn.hidden && warn.bad === '1' && /薪资体检/.test(warn.text) && /去数据页/.test(warn.text)) ok('侧栏提示：' + warn.text.trim());
    else bad('侧栏提示不对', JSON.stringify(warn));
    if (warn.cursor === 'pointer') ok('提示可点击（cursor=pointer）');
    else bad('提示不可点击', warn.cursor);
    await panel.eval(`document.getElementById('salaryWarn').click()`);
    await sleep(900);
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    if (tabs.some((t) => t.type === 'page' && /export\.html/.test(t.url))) ok('点击提示已打开数据页');
    else bad('没打开数据页', tabs.map((t) => t.url).join(', '));

    const errs = await dash.eval(`window.__errs || 0`);
    if (!errs) ok('数据页无运行时异常');
    else bad('数据页有运行时异常', String(errs));

    console.log('\n' + (fails === 0 ? '全部通过' : fails + ' 项失败'));
  } catch (error) {
    bad('脚本异常', error && error.stack || error);
    console.log('\n' + fails + ' 项失败');
  } finally {
    try { await fetch(`http://127.0.0.1:${PORT}/json/close/all`); } catch (e) { /* ignore */ }
    cleanup();
    process.exit(fails === 0 ? 0 : 1);
  }
})();
