#!/usr/bin/env node
/**
 * dev/e2e-industry.js — 行业二级筛选端到端验证
 *
 * 验的是「面板里的分组和条数从哪来、脏值会不会分裂、选一级 vs 选叶子分别筛什么」：
 *   数据里的 industry → 归到一级组 → 左栏只切浏览、右栏「整组/叶子」才筛
 *   → 与收藏并列叠加 → 清除筛选一次复位。
 *
 * 不用单测的原因和 e2e-fav 一样：没有算法，全是 DOM + storage。
 * 几个必查的坑：带多余空格的行业被当成两个叶子、「未标注」被算进某个组的条数、
 * 名单外的行业（BOSS 改过名）在面板里消失、点左栏就误触发筛选。
 *
 * 跑法：node dev/e2e-industry.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9422;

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

const BASE = {
  salary: '30-45K',
  salaryStatus: 'ok',
  salaryMin: 30,
  salaryMax: 45,
  experience: '5-10年',
  education: '本科',
  skills: ['Java'],
  description: '负责后端开发，熟悉 Java、MySQL',
  crawlTime: Date.now()
};

// 七条覆盖六种情况：正常 / 带多余空格 / 同组第二个词 / 另一个一级组 /
// 名单外的旧行业（要落到「其他」）/ 老数据缺字段（要走「未标注」）
const JOBS = [
  Object.assign({}, BASE, {
    id: 'ind-1', title: 'Java 后端（互联网）', company: '甲公司',
    location: '深圳·南山区', industry: '互联网'
  }),
  Object.assign({}, BASE, {
    id: 'ind-2', title: 'Java 后端（空格脏值）', company: '乙公司',
    location: '深圳·宝安区', industry: '  互联网   '
  }),
  Object.assign({}, BASE, {
    id: 'ind-3', title: '算法工程师', company: '丙公司',
    location: '杭州·余杭区', industry: '人工智能'
  }),
  Object.assign({}, BASE, {
    id: 'ind-4', title: '电商运营系统开发', company: '丁公司',
    location: '深圳·南山区', industry: '电子商务'
  }),
  Object.assign({}, BASE, {
    id: 'ind-5', title: '早期采集的岗位', company: '戊公司',
    location: '广州·天河区'
  }),
  Object.assign({}, BASE, {
    id: 'ind-6', title: '芯片验证工程师', company: '己公司',
    location: '上海·浦东新区', industry: '半导体/芯片'
  }),
  Object.assign({}, BASE, {
    id: 'ind-7', title: '内容策划（旧行业名）', company: '庚公司',
    location: '北京·朝阳区', industry: '文化传媒'
  })
];

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-ind-' + Date.now());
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
    const v = await waitCdp();
    console.log('\n== 运行时（' + v.Browser + '）==');

    let sw = null;
    for (let i = 0; i < 15 && !sw; i++) {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      sw = list.find((t) => t.type === 'service_worker' && t.url.includes(EXT));
      if (!sw) await sleep(400);
    }
    if (sw) ok('service worker 已启动');
    else bad('找不到 service worker');

    // ---- 造数据 ----
    const seed = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1200);
    await seed.eval(`(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(JOBS)},
        favorites: { 'ind-1': 1765700000000 }
      });
      return { ok: true };
    })()`);
    info('已写入 7 条岗位（互联网 2 / 人工智能 1 / 电子商务 1 / 半导体 1 / 文化传媒 1 / 缺字段 1）');
    seed.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed.targetId}`);
    await sleep(500);

    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);
    await dash.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(300);

    // 页面里的小工具：统一用「点真按钮」而不是直接改状态，
    // 这样连事件绑没绑上都一起验了
    await dash.eval(`(() => {
      window.__errs = 0;
      addEventListener('error', () => { window.__errs++; });
      const q = (sel) => Array.from(document.querySelectorAll(sel));
      window.__t = {
        areaOpen: () => document.getElementById('areaBtn').click(),
        clickArea: (name) => {
          const b = q('#areaList [data-area]').find((x) => x.dataset.area === name);
          if (!b) return false; b.click(); return true;
        },
        clickAreaClear: () => document.getElementById('areaClear').click(),
        area: () => ({
          btn: document.getElementById('areaBtnText').textContent,
          aria: document.getElementById('areaBtn').getAttribute('aria-expanded'),
          panel: !document.getElementById('areaPanel').hidden,
          items: q('#areaList [data-area]').map((b) => ({
            name: b.dataset.area,
            count: Number((b.children[1] || {}).textContent || 0),
            on: b.classList.contains('on')
          })),
          on: q('#areaList [data-area].on').map((b) => b.dataset.area),
          rows: q('#tableWrap tbody tr').length,
          note: document.getElementById('previewNote').textContent,
          resetHidden: document.getElementById('filterReset').hidden
        }),
        open: () => document.getElementById('industryBtn').click(),
        panelOpen: () => !document.getElementById('industryPanel').hidden,
        rail: () => q('#industryRail .ind-group').map((b) => ({
          name: (b.children[0] || {}).textContent || '',
          count: Number((b.children[1] || {}).textContent || 0),
          missing: !!b.dataset.missing,
          on: b.classList.contains('on'),
          sel: b.classList.contains('sel')
        })),
        grid: () => q('#industryGrid .ind-leaf').map((b) => ({
          name: (b.children[0] || {}).textContent || '',
          count: Number((b.children[1] || {}).textContent || 0),
          whole: !!b.dataset.whole,
          on: b.classList.contains('on')
        })),
        clickRail: (name) => {
          const b = q('#industryRail [data-rail]').find((x) => x.dataset.rail === name);
          if (!b) return false; b.click(); return true;
        },
        clickLeaf: (key) => {
          const b = q('#industryGrid [data-leaf]').find((x) => x.dataset.leaf === key);
          if (!b) return false; b.click(); return true;
        },
        clickWhole: () => {
          const b = document.querySelector('#industryGrid [data-whole]');
          if (!b) return false; b.click(); return true;
        },
        clickMissing: () => {
          const b = document.querySelector('#industryRail [data-missing]');
          if (!b) return false; b.click(); return true;
        },
        state: () => ({
          rows: q('#tableWrap tbody tr').length,
          btn: document.getElementById('industryBtnText').textContent,
          aria: document.getElementById('industryBtn').getAttribute('aria-expanded'),
          panel: !document.getElementById('industryPanel').hidden,
          note: document.getElementById('previewNote').textContent,
          filterNote: document.getElementById('filterNote').textContent,
          resetHidden: document.getElementById('filterReset').hidden,
          picked: typeof industryPicked === 'undefined' ? [] : Array.from(industryPicked),
          panelRight: Math.round(document.getElementById('industryPanel').getBoundingClientRect().right)
        })
      };
      return true;
    })()`);

    const state = () => dash.eval('window.__t.state()');
    const open = async () => { await dash.eval('window.__t.open()'); await sleep(150); };
    const ensureOpen = async () => {
      if (await dash.eval('window.__t.panelOpen()')) return;
      await open();
    };
    const clickRail = async (name) => { const r = await dash.eval(`window.__t.clickRail(${JSON.stringify(name)})`); await sleep(150); return r; };
    const clickLeaf = async (key) => { const r = await dash.eval(`window.__t.clickLeaf(${JSON.stringify(key)})`); await sleep(300); return r; };

    console.log('\n== 1. 筛选栏是按钮，初始未筛选 ==');
    let s = await state();
    if (s.btn === '全部行业') ok('按钮初始写着「全部行业」');
    else bad('初始按钮文案不对', s.btn);
    if (s.aria === 'false' && !s.panel) ok('面板默认收起，aria-expanded=false');
    else bad('面板初始状态不对', `aria=${s.aria} panel=${s.panel}`);
    if (s.rows === 7) ok('未筛选时 7 条全在');
    else bad('初始条数不对', 'rows=' + s.rows);

    console.log('\n== 1b. 地区多选 ==');
    let ar = await dash.eval('window.__t.area()');
    if (ar.btn === '全部地区' && !ar.panel && ar.aria === 'false') ok('地区按钮初始写着「全部地区」，面板收起');
    else bad('地区初始状态不对', JSON.stringify(ar));
    await dash.eval('window.__t.areaOpen()');
    await sleep(150);
    ar = await dash.eval('window.__t.area()');
    if (ar.panel && ar.aria === 'true') ok('点地区按钮展开多选面板');
    else bad('地区面板没展开', JSON.stringify(ar));
    if (ar.items.length === 6) ok('列出 6 个区县（按数据自动识别）');
    else bad('区县数量不对', JSON.stringify(ar.items.map((i) => i.name)));
    if (ar.items[0].name === '南山区' && ar.items[0].count === 2) ok('按命中条数降序：南山区 2 条排第一');
    else bad('地区排序/条数不对', JSON.stringify(ar.items[0]));

    if (await dash.eval(`window.__t.clickArea('南山区')`)) ok('点选「南山区」');
    else bad('找不到南山区');
    await sleep(250);
    ar = await dash.eval('window.__t.area()');
    if (ar.rows === 2 && ar.panel) ok('筛出 2 条，面板保持展开方便继续选');
    else bad('单选结果或面板状态不对', JSON.stringify({ rows: ar.rows, panel: ar.panel }));
    if (ar.btn === '南山区' && ar.on.join(',') === '南山区') ok('按钮显示「南山区」，选项带 ✓');
    else bad('选中状态不对', JSON.stringify(ar));
    if (ar.note.indexOf('南山区') >= 0 && ar.note.indexOf('从 7 条中筛选') >= 0) ok('口径写「南山区 · 从 7 条中筛选」');
    else bad('地区口径不对', ar.note);
    if (!ar.resetHidden) ok('「清除筛选」出现');
    else bad('清除筛选没出现');

    await dash.eval(`window.__t.clickArea('宝安区')`);
    await sleep(250);
    ar = await dash.eval('window.__t.area()');
    if (ar.rows === 3) ok('再选「宝安区」→ 2+1=3 条（多选取并集）');
    else bad('多选并集不对', 'rows=' + ar.rows);
    if (ar.btn === '已选 2 个地区' && ar.on.length === 2 && ar.on.indexOf('南山区') >= 0 && ar.on.indexOf('宝安区') >= 0) {
      ok('按钮显示「已选 2 个地区」，两个选项都带 ✓');
    } else {
      bad('多选按钮/高亮不对', JSON.stringify(ar));
    }
    if (ar.note.indexOf('地区已选 2 个') >= 0) ok('口径写「地区已选 2 个」');
    else bad('多选口径不对', ar.note);

    await dash.eval(`window.__t.clickArea('南山区')`);
    await sleep(250);
    ar = await dash.eval('window.__t.area()');
    if (ar.rows === 1 && ar.btn === '宝安区') ok('再点「南山区」取消勾选 → 只剩宝安区 1 条');
    else bad('取消勾选不对', JSON.stringify({ rows: ar.rows, btn: ar.btn, on: ar.on }));

    await dash.eval('window.__t.clickAreaClear()');
    await sleep(250);
    ar = await dash.eval('window.__t.area()');
    if (ar.rows === 7 && ar.btn === '全部地区' && ar.on.length === 0) ok('点「清空」→ 7 条全部回来');
    else bad('地区清空不对', JSON.stringify({ rows: ar.rows, btn: ar.btn, on: ar.on }));
    if (ar.resetHidden) ok('清空后「清除筛选」隐藏');
    else bad('清空后清除筛选还在');
    await dash.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(150);
    ar = await dash.eval('window.__t.area()');
    if (!ar.panel && ar.aria === 'false') ok('Esc 收起地区面板，aria 同步');
    else bad('地区面板没关', JSON.stringify(ar));

    console.log('\n== 2. 展开面板：左栏是官方树的顺序，条数按组统计 ==');
    await open();
    s = await state();
    if (s.panel && s.aria === 'true') ok('点按钮展开面板，aria 同步为 true');
    else bad('面板没展开或 aria 没同步', JSON.stringify(s));
    if (s.panelRight <= 1280) ok('面板没顶出窗口（right=' + s.panelRight + '）');
    else bad('面板溢出窗口', 'right=' + s.panelRight);

    const rail = await dash.eval('window.__t.rail()');
    info('左栏：' + rail.map((r) => `${r.name} ${r.count}`).join(' | '));
    const names = rail.map((r) => r.name);
    if (JSON.stringify(names) === JSON.stringify(['互联网/AI', '电子/通信/半导体', '其他', '未标注'])) {
      ok('左栏四组：互联网/AI、电子/通信/半导体、其他、未标注（树的顺序，未标注在最后）');
    } else {
      bad('左栏分组或顺序不对', JSON.stringify(names));
    }
    const byName = new Map(rail.map((r) => [r.name, r.count]));
    if (byName.get('互联网/AI') === 4) ok('互联网/AI 4 条（含带多余空格那条）');
    else bad('互联网/AI 条数不对', String(byName.get('互联网/AI')));
    if (byName.get('电子/通信/半导体') === 1) ok('半导体/芯片 归到「电子/通信/半导体」');
    else bad('半导体组条数不对', String(byName.get('电子/通信/半导体')));
    if (byName.get('其他') === 1) ok('名单外的「文化传媒」落到「其他」，没消失');
    else bad('「其他」条数不对', String(byName.get('其他')));
    if (byName.get('未标注') === 1) ok('缺字段那单独进「未标注」，没混进「其他」');
    else bad('「未标注」条数不对', String(byName.get('未标注')));
    if (rail[0].on) ok('默认高亮第一组，右栏显示它的叶子');
    else bad('没有默认高亮的组');

    console.log('\n== 3. 右栏：整组 + 组内行业，脏值不分裂 ==');
    let grid = await dash.eval('window.__t.grid()');
    info('右栏：' + grid.map((g) => `${g.name} ${g.count}`).join(' | '));
    const cells = grid.map((g) => g.name);
    if (cells[0] === '整组' && grid[0].count === 4) ok('第一格是「整组 4」，想看整组不用挨个点');
    else bad('整组格不对', JSON.stringify(grid[0]));
    // 条数相同（都是 1）时按树里的位次：电子商务在人工智能前面
    if (JSON.stringify(cells.slice(1)) === JSON.stringify(['互联网', '电子商务', '人工智能'])) {
      ok('组内叶子按条数降序，条数相同按树的位次：互联网 2、电子商务 1、人工智能 1');
    } else {
      bad('叶子列表或排序不对', JSON.stringify(cells));
    }
    if (grid.find((g) => g.name === '互联网').count === 2) ok('带多余空格的那条并进了「互联网」，没分裂成两项');
    else bad('脏值被当成另一个行业', JSON.stringify(grid));
    if (!grid.some((g) => g.name === '未标注')) ok('「未标注」不出现在行业组里（它是缺字段，不是行业）');
    else bad('未标注混进了叶子');

    // 一张图核对左栏宽度、三列网格、深色主题下的对比度
    const shotDir = path.join(__dirname, 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    const shot = await dash.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'filter-industry.png'), Buffer.from(shot.data, 'base64'));
    info('筛选面板截图（深色）→ dev/shots/filter-industry.png');

    // 浅色也留一张：面板的颜色全走变量，切换主题时最容易漏掉固定色
    await dash.eval(`document.documentElement.setAttribute('data-theme', 'light')`);
    await sleep(250);
    const shotLight = await dash.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'filter-industry-light.png'), Buffer.from(shotLight.data, 'base64'));
    await dash.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await sleep(200);
    info('筛选面板截图（浅色）→ dev/shots/filter-industry-light.png');

    console.log('\n== 4. 点叶子：多选生效、面板不收起、口径写两级 ==');
    if (await clickLeaf('人工智能')) ok('点到了「人工智能」');
    else bad('右栏找不到「人工智能」');
    s = await state();
    if (s.rows === 1) ok('筛出 1 条');
    else bad('条数不对', 'rows=' + s.rows);
    if (s.panel) ok('多选面板保持展开，方便继续点别的行业');
    else bad('面板被收起了');
    if (s.btn === '人工智能') ok('按钮改成「人工智能」');
    else bad('按钮文案没跟着变', s.btn);
    if (s.note.indexOf('互联网/AI › 人工智能') >= 0 && s.note.indexOf('从 7 条中筛选') >= 0) {
      ok('口径写明「互联网/AI › 人工智能 · 从 7 条中筛选」');
    } else {
      bad('口径没写清两级', s.note);
    }
    if (s.picked.length === 1 && s.picked[0] === '人工智能') ok('状态里只有一个叶子 token');
    else bad('选中状态不对', JSON.stringify(s.picked));
    if (!s.resetHidden) ok('「清除筛选」按钮出现');
    else bad('清除筛选没出现');

    console.log('\n== 5. 点左栏只切浏览，不筛 ==');
    await ensureOpen();
    if (await clickRail('电子/通信/半导体')) ok('左栏切到「电子/通信/半导体」');
    else bad('左栏找不到半导体组');
    s = await state();
    if (s.rows === 1 && s.panel) ok('只是换了浏览组：面板还开着，表格条数不变');
    else bad('点左栏把筛选触发了', JSON.stringify(s));
    grid = await dash.eval('window.__t.grid()');
    if (grid.length === 2 && grid[1].name === '半导体/芯片') ok('右栏换成该组的叶子：整组 + 半导体/芯片');
    else bad('右栏没切换', JSON.stringify(grid));

    console.log('\n== 6. 「整组」加入多选：与已选叶子取并集 ==');
    await dash.eval('window.__t.clickWhole()');
    await sleep(300);
    s = await state();
    if (s.rows === 2) ok('人工智能 1 条 + 电子/通信/半导体整组 1 条 → 并集 2 条');
    else bad('整组并集不对', JSON.stringify({ rows: s.rows, picked: s.picked }));
    if (s.note.indexOf('互联网/AI › 人工智能') >= 0 && s.note.indexOf('电子/通信/半导体 › 整组') >= 0) {
      ok('口径同时列出两个已选条件');
    } else {
      bad('多选口径漏项', s.note);
    }
    if (s.btn === '已选 2 个行业') ok('按钮显示「已选 2 个行业」');
    else bad('按钮文案不对', s.btn);
    if (s.picked.indexOf('人工智能') >= 0 && s.picked.indexOf('G:电子/通信/半导体') >= 0) {
      ok('状态里同时有叶子 token 和整组 token');
    } else {
      bad('整组 token 不对', JSON.stringify(s.picked));
    }

    console.log('\n== 7. 「其他」组里能选到名单外的旧行业 ==');
    await ensureOpen();
    await clickRail('其他');
    grid = await dash.eval('window.__t.grid()');
    if (grid.some((g) => g.name === '文化传媒')) ok('「其他」组里能看到「文化传媒」');
    else bad('名单外的行业丢了', JSON.stringify(grid));
    await clickLeaf('文化传媒');
    s = await state();
    if (s.rows === 3 && s.note.indexOf('其他 › 文化传媒') >= 0) ok('再加一个旧行业词 → 并集 3 条，照样能筛出来');
    else bad('筛「其他」里的词不对', JSON.stringify({ rows: s.rows, note: s.note }));

    console.log('\n== 8. 「未标注」只认缺字段的老数据 ==');
    await ensureOpen();
    if (await dash.eval('window.__t.clickMissing()')) ok('左栏有「未标注」入口');
    else bad('找不到未标注入口');
    await sleep(300);
    s = await state();
    if (s.rows === 4) ok('并上缺字段的 1 条 → 4 条（未标注不混进其他）');
    else bad('未标注并集不对', 'rows=' + s.rows);
    if (s.btn === '已选 4 个行业') ok('按钮显示「已选 4 个行业」');
    else bad('按钮文案不对', s.btn);
    if (s.note.indexOf('行业：') >= 0 && s.note.indexOf('等 4 项') >= 0) ok('口径摘要写「行业：… 等 4 项」');
    else bad('多选口径摘要不对', s.note);

    const railNone = await dash.eval('window.__t.rail()');
    const missingRail = railNone.find((r) => r.missing);
    if (missingRail && missingRail.sel && !missingRail.on) ok('左栏「未标注」标出已选（✓），浏览高亮仍在当前分组');
    else bad('未标注选中标记不对', JSON.stringify(missingRail));
    await clickRail('互联网/AI');
    s = await state();
    if (s.panel && s.rows === 4) ok('切回互联网/AI 浏览组：筛选结果不变');
    else bad('切换浏览组影响了筛选', JSON.stringify({ panel: s.panel, rows: s.rows }));

    console.log('\n== 9. 行业清空后单选整组 + 与收藏叠加（交集，不是覆盖）==');
    await dash.eval(`document.getElementById('industryClear').click()`);
    await sleep(250);
    s = await state();
    if (s.picked.length === 0 && s.rows === 7 && s.btn === '全部行业') ok('「清空」清掉全部已选行业');
    else bad('行业清空不对', JSON.stringify({ picked: s.picked, rows: s.rows, btn: s.btn }));
    if (s.panel) ok('清空后面板仍开着，方便接着选');
    else bad('清空后把面板关了');
    await clickRail('互联网/AI');
    await dash.eval('window.__t.clickWhole()');
    await sleep(300);
    s = await state();
    if (s.rows === 4) ok('只选互联网/AI 整组 → 4 条');
    else bad('整组筛选不对', 'rows=' + s.rows);
    await dash.eval(`(() => {
      const f = document.getElementById('filterFav');
      f.value = '1';
      f.dispatchEvent(new Event('change'));
    })()`);
    await sleep(400);
    s = await state();
    if (s.rows === 1) ok('互联网/AI 整组 4 条 + 只看已收藏 → 1 条（不同维度取交集）');
    else bad('叠加结果不对', 'rows=' + s.rows);
    if (s.note.indexOf('互联网/AI › 整组') >= 0 && s.note.indexOf('只看已收藏') >= 0) {
      ok('口径同时列出两个条件：' + s.note.slice(0, 56));
    } else {
      bad('口径漏了某个条件', s.note);
    }

    console.log('\n== 10. 清除筛选一次复位 ==');
    await dash.eval(`document.getElementById('filterReset').click()`);
    await sleep(500);
    s = await state();
    if (s.rows === 7) ok('7 条全部回来');
    else bad('复位后条数不对', 'rows=' + s.rows);
    if (s.btn === '全部行业' && s.picked.length === 0) ok('行业状态清空，按钮回「全部行业」');
    else bad('行业没复位', JSON.stringify(s));
    if (s.resetHidden) ok('「清除筛选」自身隐藏');
    else bad('清除后按钮还在');
    if (s.note.indexOf('整组') === -1) ok('口径里的行业条件已清掉');
    else bad('口径还留着行业', s.note);
    if (!s.panel) ok('清除筛选同时收起行业面板');
    else bad('清除筛选后面板还开着');

    console.log('\n== 11. 点外面 / Esc 都能关面板 ==');
    await open();
    if (await dash.eval(`(() => { document.querySelector('header h1').click(); return !window.__t.panelOpen(); })()`)) {
      ok('点面板外面自动收起');
    } else {
      bad('点外面没收起');
    }
    await open();
    await dash.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(150);
    s = await state();
    if (!s.panel && s.aria === 'false') ok('Esc 收起，aria 同步');
    else bad('Esc 没关或 aria 没同步', JSON.stringify(s));

    await dash.eval('window.__t.areaOpen()');
    await sleep(150);
    if (await dash.eval(`(() => { document.querySelector('header h1').click(); return !window.__t.area().panel; })()`)) {
      ok('地区面板点外面自动收起');
    } else {
      bad('地区面板点外面没收起');
    }

    console.log('\n== 12. 筛选不落库，也没有未捕获异常 ==');
    const keys = await dash.eval(`chrome.storage.local.get(null).then((all) => Object.keys(all).sort())`);
    if (keys.indexOf('industryFilter') === -1 && keys.indexOf('industryGroup') === -1) {
      ok('storage 里没有行业筛选键（筛选是纯视图状态）');
    } else {
      bad('筛选条件被写进了 storage', JSON.stringify(keys));
    }
    const errors = await dash.eval('window.__errs || 0');
    if (!errors) ok('数据页无未捕获异常');
    else bad('有未捕获异常', String(errors));

    console.log('\n=== ' + (fails ? 'FAIL ' + fails : '全部通过') + ' ===');
  } catch (error) {
    console.log('\n  ERROR ' + (error && error.message));
    fails++;
  } finally {
    cleanup();
  }
  process.exit(fails ? 1 : 0);
})();
