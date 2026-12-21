#!/usr/bin/env node
/**
 * dev/e2e-batch-delete.js — 批量删除 + 工具栏清理 + 批量沟通去上限 的端到端验证
 *
 * 验的是数据页真实交互：
 *   1. 「数据体检」按钮已从工具栏移除（代码仍在，只是没有入口）
 *   2. 勾选两行 → 「批量删除（2）」可用 → 一击进入确认态、再击才删
 *   3. 岗位删掉的同时，scores / favorites 对应项一起清掉；greeted 作为联系痕迹保留
 *   4. applyPreview 不再返回每日额度字段
 *
 * 跑法：node dev/e2e-batch-delete.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9427;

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

const NOW = Date.now();
const mkJob = (id, extra) => Object.assign({
  id: id,
  title: '岗位 ' + id,
  company: '公司 ' + id,
  salary: '30-45K',
  salaryStatus: 'ok',
  salaryMin: 30,
  salaryMax: 45,
  location: '深圳·南山区',
  description: '负责后端系统设计与开发，熟悉 Java、Spring Boot、MySQL',
  url: 'https://www.zhipin.com/job_detail/' + id + '.html',
  crawlTime: new Date(NOW - 86400000).toISOString()
}, extra || {});

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-batchdel-' + Date.now());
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

    const jobs = [mkJob('d1'), mkJob('d2'), mkJob('d3'), mkJob('d4')];
    const scores = {
      d1: { v: 5, score: 88, verdict: 'strong', by: 'ai' },
      d2: { v: 5, score: 70, verdict: 'partial', by: 'rule' },
      d3: { v: 5, score: 65, verdict: 'partial', by: 'rule' }
    };
    const favorites = { d1: NOW - 1000, d3: NOW - 500 };
    const greeted = { d1: { at: NOW - 2000 } };

    const seed = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1000);
    await seed.eval(`(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(jobs)},
        scores: ${JSON.stringify(scores)},
        favorites: ${JSON.stringify(favorites)},
        greeted: ${JSON.stringify(greeted)},
        profile: { titles: ['Java 后端'], city: '深圳', salaryMin: 25, salaryMax: 40, coreSkills: ['Java'], years: 8, education: '本科' },
        profileVersion: 3
      });
      return true;
    })()`);
    seed.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${seed.targetId}`);
    await sleep(500);

    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);

    console.log('\n== 1. 工具栏：数据体检入口已移除，批量删除默认禁用 ==');
    {
      const view = await dash.eval(`({
        diagBtn: !!document.getElementById('btnDiag'),
        diagPanelStillThere: !!document.getElementById('diagPanel'),
        delDisabled: document.getElementById('btnBatchDel').disabled,
        delLabel: document.getElementById('btnBatchDel').textContent,
        rows: document.querySelectorAll('#tableWrap tbody tr').length
      })`);
      if (!view.diagBtn) ok('工具栏不再有「数据体检」按钮');
      else bad('数据体检按钮还在');
      if (view.diagPanelStillThere) ok('诊断面板节点保留（隐藏，代码没删）');
      else bad('诊断面板节点被删了（约定只去掉按钮）');
      if (view.delDisabled && view.delLabel === '批量删除') ok('未勾选时批量删除禁用：' + view.delLabel);
      else bad('批量删除初始态不对', JSON.stringify(view));
      if (view.rows === 4) ok('初始 4 行数据');
      else bad('初始行数不对', view.rows);
    }

    console.log('\n== 2. 勾选两行：按钮带数量并可用 ==');
    await dash.eval(`(() => {
      for (const id of ['d1', 'd2']) {
        const box = document.querySelector('input[data-pick="' + id + '"]');
        if (box && !box.checked) box.click();
      }
    })()`);
    await sleep(500);
    {
      const view = await dash.eval(`({
        disabled: document.getElementById('btnBatchDel').disabled,
        label: document.getElementById('btnBatchDel').textContent,
        pickedRows: document.querySelectorAll('tr.picked').length
      })`);
      if (view.label === '批量删除（2）' && !view.disabled) ok('按钮显示选中数量并可用：' + view.label);
      else bad('勾选后按钮状态不对', JSON.stringify(view));
      if (view.pickedRows === 2) ok('选中行有视觉标记（2 行）');
      else bad('选中行标记不对', view.pickedRows);
    }

    console.log('\n== 3. 两击确认：第一击只提示，不删 ==');
    await dash.eval(`document.getElementById('btnBatchDel').click()`);
    await sleep(400);
    {
      const view = await dash.eval(`(async () => {
        const st = await chrome.storage.local.get('jobs');
        return {
          label: document.getElementById('btnBatchDel').textContent,
          confirming: document.getElementById('btnBatchDel').classList.contains('confirming'),
          count: (st.jobs || []).length
        };
      })()`);
      if (view.confirming && /确认删除勾选的 2 条/.test(view.label)) ok('第一击进入确认态：' + view.label);
      else bad('第一击确认态不对', JSON.stringify(view));
      if (view.count === 4) ok('此时还没删（仍 4 条）');
      else bad('第一击就删了', view.count);
    }

    console.log('\n== 4. 再点一次：岗位 + 评分 + 收藏一起清，greeted 保留 ==');
    await dash.eval(`document.getElementById('btnBatchDel').click()`);
    await sleep(1200);
    {
      const st = await dash.eval(`(async () => {
        const d = await chrome.storage.local.get(['jobs', 'scores', 'favorites', 'greeted']);
        return {
          ids: (d.jobs || []).map((j) => j.id),
          scores: Object.keys(d.scores || {}),
          favs: Object.keys(d.favorites || {}),
          greeted: Object.keys(d.greeted || {}),
          rows: document.querySelectorAll('#tableWrap tbody tr').length,
          label: document.getElementById('btnBatchDel').textContent,
          disabled: document.getElementById('btnBatchDel').disabled
        };
      })()`);
      if (st.ids.join(',') === 'd3,d4') ok('jobs 剩 d3,d4');
      else bad('jobs 删错了', st.ids.join(','));
      if (!st.scores.includes('d1') && !st.scores.includes('d2') && st.scores.includes('d3')) {
        ok('scores 清掉 d1/d2，保留 d3（d4 由页面按画像重算）：' + st.scores.join(','));
      } else {
        bad('scores 清理不对', st.scores.join(','));
      }
      if (st.favs.join(',') === 'd3') ok('favorites 只清掉 d1，保留 d3');
      else bad('favorites 清理不对', st.favs.join(','));
      if (st.greeted.join(',') === 'd1') ok('greeted 保留 d1（联系痕迹不随删除丢失）');
      else bad('greeted 被误删', st.greeted.join(','));
      if (st.rows === 2) ok('页面即时刷新为 2 行');
      else bad('页面行数没刷新', st.rows);
      if (st.disabled && st.label === '批量删除') ok('删完清空勾选，按钮回到禁用态');
      else bad('删完按钮态不对', JSON.stringify(st));
    }

    console.log('\n== 5. 批量沟通确认数据不再带每日额度 ==');
    {
      const preview = await dash.eval(`chrome.runtime.sendMessage({ action: 'applyPreview', ids: ['d3'] })`);
      if (preview && preview.success && !('quota' in preview)) ok('applyPreview 不再返回 quota');
      else bad('applyPreview 仍带 quota 或失败', JSON.stringify(preview));
      if (preview && preview.config && preview.config.dailyLimit === undefined) ok('config 不再有 dailyLimit');
      else bad('config 仍有 dailyLimit', JSON.stringify(preview && preview.config));
    }

    console.log('\n=== ' + (fails ? 'FAIL ' + fails : '全部通过') + ' ===');
  } catch (error) {
    console.log('\n  ERROR ' + (error && error.message));
    fails++;
  } finally {
    cleanup();
  }
  process.exit(fails ? 1 : 0);
})();
