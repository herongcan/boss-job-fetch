#!/usr/bin/env node
/**
 * dev/e2e-contact-filter.js — 「已沟通 / 未沟通」筛选端到端验证
 *
 * 覆盖：选项计数（含旧的数字时间戳与 pending 记录都算已沟通）、
 * 单独筛选、与地区/收藏等其它条件叠加取交集、
 * greeted 变化后列表与计数实时更新、已沟通清空时筛选自动收回、清除筛选复位。
 *
 * 跑法：node dev/e2e-contact-filter.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9437;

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
  description: '负责后端开发，熟悉 Java',
  crawlTime: Date.now()
};
const JOBS = [
  Object.assign({}, base, { id: 'ct-1', title: 'A 已沟通(旧时间戳)', company: '甲公司', location: '深圳·南山区' }),
  Object.assign({}, base, { id: 'ct-2', title: 'B 已沟通待核对', company: '乙公司', location: '成都' }),
  Object.assign({}, base, { id: 'ct-3', title: 'C 未沟通', company: '丙公司', location: '深圳·南山区' }),
  Object.assign({}, base, { id: 'ct-4', title: 'D 未沟通', company: '丁公司', location: '成都' })
];

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-contact-' + Date.now());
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
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(JOBS)},
        favorites: { 'ct-1': Date.now() },
        greeted: { 'ct-1': ${Date.now() - 100000}, 'ct-2': { at: ${Date.now()}, unverified: true } }
      });
      return { ok: true };
    })()`);
    info('已写入 4 条岗位：ct-1/ct-2 已沟通（旧时间戳 + 待核对），ct-3/ct-4 未沟通');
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
          const sel = document.getElementById('filterContact');
          return {
            value: sel.value,
            options: Array.from(sel.options).map((o) => ({ text: o.textContent, disabled: o.disabled })),
            rows: Array.from(document.querySelectorAll('#tableWrap tbody tr')).map((tr) => tr.querySelector('td.title').textContent.trim()),
            note: document.getElementById('previewNote').textContent,
            resetVisible: !document.getElementById('filterReset').hidden
          };
        },
        setContact: (v) => {
          const sel = document.getElementById('filterContact');
          sel.value = v;
          sel.dispatchEvent(new Event('change'));
        },
        setFav: (v) => {
          const sel = document.getElementById('filterFav');
          sel.value = v;
          sel.dispatchEvent(new Event('change'));
        },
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

    console.log('\n== 1. 初始计数与状态 ==');
    let s = await dash.eval('window.__c.state()');
    if (s.value === '' && s.rows.length === 4) ok('默认全部沟通状态：4 条全在');
    else bad('初始状态不对', JSON.stringify(s));
    if (s.options[1].text === '已沟通（2）' && !s.options[1].disabled) ok('已沟通计数 = 2（待核对也算已沟通）');
    else bad('已沟通选项不对', JSON.stringify(s.options[1]));
    if (s.options[2].text === '未沟通（2）' && !s.options[2].disabled) ok('未沟通计数 = 2');
    else bad('未沟通选项不对', JSON.stringify(s.options[2]));

    console.log('\n== 2. 只看已沟通 ==');
    await dash.eval(`window.__c.setContact('yes')`);
    await sleep(300);
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 2 && s.rows.some((t) => t.includes('A 已沟通')) && s.rows.some((t) => t.includes('B 已沟通'))) {
      ok('筛出 2 条已沟通（含待核对那条）');
    } else bad('已沟通筛选结果不对', JSON.stringify(s.rows));
    if (s.note.includes('已沟通')) ok('口径写明「已沟通」：' + s.note.slice(0, 50));
    else bad('口径没写已沟通', s.note);
    if (s.resetVisible) ok('「清除筛选」出现');
    else bad('清除筛选没出现');

    console.log('\n== 3. 与其它条件叠加（交集） ==');
    await dash.eval(`window.__c.clickArea('南山区')`);
    await sleep(300);
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].includes('A 已沟通')) ok('已沟通 + 南山区 → 1 条（交集）');
    else bad('叠加地区结果不对', JSON.stringify(s.rows));
    if (s.note.includes('南山区') && s.note.includes('已沟通')) ok('口径同时列出两个条件');
    else bad('叠加口径不对', s.note);

    await dash.eval(`window.__c.clickArea('南山区')`); // 取消地区
    await sleep(200);
    await dash.eval(`window.__c.setFav('1')`);
    await sleep(300);
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 1 && s.rows[0].includes('A 已沟通')) ok('已沟通 + 只看已收藏 → 1 条（交集）');
    else bad('叠加收藏结果不对', JSON.stringify(s.rows));
    if (s.note.includes('只看已收藏') && s.note.includes('已沟通')) ok('口径同时列出收藏与沟通条件');
    else bad('收藏叠加口径不对', s.note);

    console.log('\n== 4. 只看未沟通 ==');
    await dash.eval(`window.__c.setFav('')`);
    await sleep(200);
    await dash.eval(`window.__c.setContact('no')`);
    await sleep(300);
    s = await dash.eval('window.__c.state()');
    if (s.rows.length === 2 && s.rows.some((t) => t.includes('C 未沟通')) && s.rows.some((t) => t.includes('D 未沟通'))) {
      ok('筛出 2 条未沟通');
    } else bad('未沟通筛选结果不对', JSON.stringify(s.rows));
    if (s.note.includes('未沟通')) ok('口径写明「未沟通」');
    else bad('口径没写未沟通', s.note);

    console.log('\n== 5. 其它页面写 greeted 后实时联动 ==');
    // 模拟刚给 ct-3 打了招呼（storage.onChanged 应该让计数与列表立刻更新）
    await dash.eval(`(async () => {
      const st = await chrome.storage.local.get('greeted');
      await chrome.storage.local.set({ greeted: Object.assign({}, st.greeted || {}, { 'ct-3': { at: Date.now() } }) });
      return true;
    })()`);
    await sleep(500);
    s = await dash.eval('window.__c.state()');
    if (s.options[1].text === '已沟通（3）' && s.options[2].text === '未沟通（1）') ok('计数实时更新：已沟通 3 / 未沟通 1');
    else bad('计数没跟着 greeted 更新', JSON.stringify(s.options));
    if (s.rows.length === 1 && s.rows[0].includes('D 未沟通')) ok('当前「未沟通」筛选下只剩 D');
    else bad('未沟通列表没实时更新', JSON.stringify(s.rows));

    console.log('\n== 6. 已沟通记录清空后筛选自动收回 ==');
    await dash.eval(`window.__c.setContact('yes')`);
    await sleep(200);
    await dash.eval(`chrome.storage.local.set({ greeted: {} })`);
    await sleep(500);
    s = await dash.eval('window.__c.state()');
    if (s.value === '' && s.rows.length === 4) ok('已沟通记录清空：筛选自动收回，4 条重新可见');
    else bad('清空 greeted 后筛选没收回', JSON.stringify(s));
    if (s.options[1].disabled && s.options[1].text === '已沟通（0）') ok('已沟通为 0 时选项禁用且计数为 0');
    else bad('已沟通归零状态不对', JSON.stringify(s.options[1]));

    console.log('\n== 7. 清除筛选复位 ==');
    await dash.eval(`chrome.storage.local.set({ greeted: { 'ct-1': Date.now() } })`);
    await sleep(400);
    await dash.eval(`window.__c.setContact('no')`);
    await sleep(300);
    await dash.eval(`window.__c.reset()`);
    await sleep(300);
    s = await dash.eval('window.__c.state()');
    if (s.value === '' && s.rows.length === 4 && !s.resetVisible) ok('「清除筛选」把沟通筛选一起复位');
    else bad('清除筛选没复位', JSON.stringify(s));

    console.log('\n== 8. 无异常 ==');
    const errors = await dash.eval(`window.__errs || 0`);
    if (!errors) ok('数据页无未捕获异常');
    else bad('数据页有未捕获异常', String(errors));

    console.log('\n=== ' + (fails ? 'FAIL ' + fails : '全部通过') + ' ===');
  } catch (error) {
    console.log('\n  ERROR ' + (error && error.message));
    fails++;
  } finally {
    cleanup();
  }
  process.exit(fails ? 1 : 0);
})();
