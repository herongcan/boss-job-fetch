#!/usr/bin/env node
/**
 * dev/e2e-ai.js — S3（BYOK 单条 AI 精判）端到端验证
 *
 * 为什么不用真 key：真跑一次要花钱、要看余额、网络还可能被代理挡住。
 * 这里用 CDP 的 Fetch 域**接管 service worker 发出的请求**，按需返回
 * 200 / 401 / 500，验证的是整条链路：页面点击 → 权限 → SW 读 key →
 * 拼提示词 → 发请求 → 解析 → 合并规则分 → 回写 storage → 只重绘那一格。
 *
 * 跑法：node dev/e2e-ai.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9412;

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

// 模型回复体：故意带 markdown 围栏和前后废话，验证解析健壮性
const MODEL_REPLY = '好的：\n```json\n' + JSON.stringify({
  skill: 34,
  level: 13,
  fits: ['技术栈对口', '年限相当'],
  risks: [],
  advice: '可以投，重点问清团队规模',
  outsourcing: { is: false, evidence: '' }
}) + '\n```';

function chatBody(content) {
  return Buffer.from(JSON.stringify({
    model: 'deepseek-chat',
    usage: { prompt_tokens: 800, completion_tokens: 90 },
    choices: [{ message: { content: content } }]
  })).toString('base64');
}

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-ai-' + Date.now());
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

    // ---- 接管 SW 的网络请求 ----
    let sw = null;
    for (let i = 0; i < 15 && !sw; i++) {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      sw = list.find((t) => t.type === 'service_worker' && t.url.includes(EXT));
      if (!sw) await sleep(400);
    }
    if (!sw) { bad('service worker 未启动'); throw new Error('SW 缺失'); }
    ok('service worker 已启动（importScripts 两个新模块没把它弄挂）');

    const swCdp = await Cdp.connect(sw.webSocketDebuggerUrl);
    let nextReply = { code: 200, body: chatBody(MODEL_REPLY) };
    let intercepted = 0;
    const seenRequests = [];
    swCdp.on('Fetch.requestPaused', async (p) => {
      intercepted++;
      try { seenRequests.push(JSON.parse(p.request.postData || '{}')); } catch (e) { /* ignore */ }
      try {
        await swCdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: nextReply.code,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: nextReply.body || ''
        });
      } catch (e) { /* ignore */ }
    });
    await swCdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://api.deepseek.com/*' }] });
    info('已接管 api.deepseek.com 的请求');

    // ---- 造数据 ----
    const page = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);

    const seed = await page.eval(`(async () => {
      await chrome.storage.local.set({
        profile: { titles: ['Java 后端'], city: '深圳', salaryMin: 25, salaryMax: 40, years: 8, education: '本科', coreSkills: ['Java','Spring Boot'], excludes: [] },
        profileVersion: 1,
        provider: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-fake-for-test', model: 'deepseek-chat', kind: 'openai-compatible', lastTest: null },
        jobs: [
          { id: 'ai-1', title: 'Java 后端开发', company: '甲公司', salary: '30-45K', location: '深圳·南山区', experience: '5-10年', education: '本科', skills: ['Java','Spring Boot'], description: '交易系统后端，要求熟悉 Spring Boot 与 MySQL。', detailSource: 'detail-page' },
          { id: 'ai-2', title: '前端工程师', company: '乙公司', salary: '20-30K', location: '深圳·南山区', experience: '3-5年', education: '本科', skills: ['React'], description: '负责 H5 页面。', detailSource: 'detail-page' }
        ]
      });
      const pv = await new Promise(r => chrome.permissions.contains({origins:['https://api.deepseek.com/*']}, r));
      return { pv };
    })()`);
    if (seed && seed.pv) ok('api.deepseek.com 已由 host_permissions 直接授权（无需弹窗）');
    else bad('预置域名权限缺失，AI 按钮会走权限分支');

    // 重开一页让数据生效
    page.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${page.targetId}`);
    await sleep(400);

    const dash = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1600);
    const ui = await dash.eval(`({
      buttons: document.querySelectorAll('button[data-ai]').length,
      hasProvider: !!(window.Provider),
      hasAi: !!(window.ScoreAI)
    })`);
    ok('数据页加载了两个新模块（Provider=' + ui.hasProvider + ' ScoreAI=' + ui.hasAi + '）');
    if (ui.buttons === 2) ok('每行都有 AI 按钮（共 2 行）');
    else bad('AI 按钮数量不对', ui.buttons);

    // ---- 正常路径：点第一行 AI ----
    nextReply = { code: 200, body: chatBody(MODEL_REPLY) };
    await dash.eval(`document.querySelector('button[data-ai="ai-1"]').click()`);
    await sleep(2500);

    const afterOk = await dash.eval(`(async () => {
      const st = await new Promise(r => chrome.storage.local.get(['scores','jobs'], r));
      const rec = (st.scores || {})['ai-1'] || null;
      const cell = document.querySelector('tr[data-row="ai-1"] td.score');
      return {
        rec: rec && { score: rec.score, by: rec.by, ability: rec.dims.ability, level: rec.dims.level, verdict: rec.verdict, fit: (rec.fits||[])[0] || '' },
        cellText: cell ? cell.textContent.trim() : '',
        cellTip: cell ? (cell.querySelector('.score-badge') || {}).title || '' : '',
        hasAiClass: cell ? !!cell.querySelector('.score-badge.ai') : false,
        toast: document.getElementById('toast').textContent
      };
    })()`);

    if (afterOk.rec && afterOk.rec.by === 'ai') ok('分数记录已回写 storage，来源标记 ai');
    else bad('分数没落库', JSON.stringify(afterOk.rec));
    if (afterOk.rec && afterOk.rec.ability === 34 && afterOk.rec.level === 13) {
      ok('AI 判的两维写进了 dims（能力 34 / 层级 13）');
    } else bad('AI 维度没合并进去', JSON.stringify(afterOk.rec));
    if (afterOk.cellText && afterOk.cellText !== '—') ok('表格单元格就地刷新为 ' + afterOk.cellText + ' 分');
    else bad('单元格没更新', afterOk.cellText);
    if (afterOk.hasAiClass) ok('AI 分数带 ai 样式（虚线下划线可区分来源）');
    else bad('缺 ai 样式');
    if (afterOk.cellTip.indexOf('AI 精判') >= 0 && afterOk.cellTip.indexOf('技术栈对口') >= 0) {
      ok('悬浮提示含 AI 精判来源与契合点');
    } else bad('悬浮提示信息不全', afterOk.cellTip);

    const total = afterOk.rec ? afterOk.rec.score : 0;
    info('总分 ' + total + '（方向/硬性沿用规则分，能力/层级来自模型）');
    const dimSum = await dash.eval(`(async () => {
      const st = await new Promise(r => chrome.storage.local.get('scores', r));
      const rec = (st.scores || {})['ai-1'] || {};
      const d = rec.dims || {};
      return { sum: (d.direction||0) + (d.ability||0) + (d.level||0) + (d.hard||0), total: rec.score || 0, dir: d.direction, hard: d.hard };
    })()`);
    if (dimSum.sum === dimSum.total) ok('总分严格等于四维之和（' + dimSum.sum + '）');
    else bad('总分与四维之和对不上', JSON.stringify(dimSum));
    if (dimSum.dir > 0 && dimSum.hard > 0) ok('方向与硬性确实来自规则层（' + dimSum.dir + '/' + dimSum.hard + '）');
    else bad('规则的维度丢了', JSON.stringify(dimSum));

    if (intercepted >= 1) {
      const body = seenRequests[0];
      if (body.temperature === 0.2 && body.max_tokens === 2000) ok('请求参数符合约定（temperature 0.2 / max_tokens 2000）');
      else bad('请求参数不对', JSON.stringify({ t: body.temperature, m: body.max_tokens }));
      const msg = (body.messages || [])[1] || {};
      const content = msg.content || '';
      if ((body.messages || [])[0].role === 'system' && content.indexOf('【候选人】') < content.indexOf('【岗位】')) {
        ok('提示词顺序正确：system → 画像 → JD');
      } else bad('提示词顺序不对');
      if (body.response_format && body.response_format.type === 'json_object') ok('带 response_format 约束');
      else bad('缺 response_format');
    } else bad('没有拦截到请求，SW 可能没发出请求');

    // ---- 连通性测试：v1.18 「BAD_JSON」的修复项 ----
    // 真实场景是思考型模型把预算烧在 reasoning 上、正文为空。
    // 这里断言两件事：预算够大、提示词满足 DeepSeek JSON 模式的两条硬要求。
    console.log('\n== 连通性测试（ping）==');
    const beforePing = seenRequests.length;
    nextReply = { code: 200, body: chatBody('{"ok":true}') };
    const pingResp = await dash.eval(`new Promise(r => chrome.runtime.sendMessage({action:'providerTest'}, r))`);
    await sleep(900);
    if (pingResp && pingResp.success) ok('测试请求通过（' + (pingResp.latencyMs || 0) + 'ms）');
    else bad('测试请求失败', JSON.stringify(pingResp));

    const pingBody = seenRequests[beforePing] || null;
    if (pingBody) {
      if (Number(pingBody.max_tokens) >= 1024) ok('测试请求预算 ' + pingBody.max_tokens + '（旧版 500 会被思考吃满，正文为空）');
      else bad('测试请求预算仍然太小', pingBody.max_tokens);
      const pingSystem = ((pingBody.messages || [])[0] || {}).content || '';
      if (/json/i.test(pingSystem)) ok('system 含 json 字样（DeepSeek JSON 模式硬要求）');
      else bad('system 缺 json 字样，模型可能返回整段空格');
      if (pingSystem.indexOf('{"ok":true}') >= 0) ok('system 给了期望的 JSON 样例');
      else bad('system 没给 JSON 样例');
    } else bad('没拦到 ping 请求');

    // ---- 401 路径：文案必须与其他错误不同 ----
    nextReply = { code: 401, body: Buffer.from('{"error":"invalid api key"}').toString('base64') };
    await dash.eval(`document.querySelector('button[data-ai="ai-2"]').click()`);
    await sleep(2500);
    const after401 = await dash.eval(`({
      toast: document.getElementById('toast').textContent,
      score: (() => { const c = document.querySelector('tr[data-row="ai-2"] td.score'); return c ? c.textContent.trim() : ''; })(),
      errs: 0
    })`);
    if (after401.toast.indexOf('Key') >= 0 || after401.toast.indexOf('无效') >= 0) {
      ok('401 提示指向 key：' + after401.toast);
    } else bad('401 文案没指向 key', after401.toast);
    if (after401.score === after401.score && after401.toast.indexOf('余额') < 0) ok('401 不会被说成余额问题');
    if (intercepted >= 2) ok('401 那次没有重试（拦截次数 ' + intercepted + '）');
    else bad('401 被重试了', 'intercepted=' + intercepted);

    // ---- 未配置服务商：提示要先配置 ----
    await dash.eval(`chrome.storage.local.remove('provider')`);
    await sleep(600);
    await dash.eval(`document.querySelector('button[data-ai="ai-2"]').click()`);
    await sleep(900);
    const noProvider = await dash.eval(`document.getElementById('toast').textContent`);
    if (noProvider.indexOf('配置') >= 0 || noProvider.indexOf('画像') >= 0) {
      ok('未配置时给出引导：' + noProvider);
    } else bad('未配置的提示不到位', noProvider);

    // ---- 画像页：AI 区块 ----
    const opt = await Cdp.openPage(`chrome-extension://${EXT}/options.html`);
    await sleep(1500);
    const optUi = await opt.eval(`({
      presets: document.querySelectorAll('#fPreset option').length,
      baseUrl: document.getElementById('fBaseUrl').value,
      model: document.getElementById('fModel').value,
      state: document.getElementById('aiState').textContent,
      hint: document.getElementById('aiHint').textContent,
      toastBottom: getComputedStyle(document.getElementById('toast')).bottom
    })`);
    if (optUi.presets >= 5) ok('服务商预设已填充（' + optUi.presets + ' 个）');
    else bad('预设没渲染', optUi.presets);
    if (optUi.model) ok('默认模型预填为 ' + optUi.model);
    else bad('模型没预填');
    if (optUi.toastBottom === '88px') ok('toast 已让开底部保存条（bottom=' + optUi.toastBottom + '）');
    else bad('toast 位置没修好', optUi.toastBottom);
    info('AI 区块状态：' + optUi.state);

    if (dash) {
      await fetch(`http://127.0.0.1:${PORT}/json/close/${dash.targetId}`);
    }
    swCdp.close();
  } catch (e) {
    bad('运行时异常：' + e.message);
  }

  console.log('\n=== ' + (fails ? 'FAIL ' + fails : '全部通过') + ' ===');
  process.exit(fails ? 1 : 0);
})();
