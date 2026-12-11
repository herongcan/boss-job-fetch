#!/usr/bin/env node
/**
 * dev/verify-package.js — 发版前的真机自查
 *
 * 为什么需要它：静态检查抓不到「页面白屏」「按钮没反应」这类问题，
 * 而手动装包点一遍每次都要若干分钟、还容易漏。这个脚本把那一遍自动化。
 *
 * 跑法：
 *   node dev/verify-package.js                 # 检查当前目录
 *   node dev/verify-package.js /path/to/unzip  # 检查解压后的 zip
 *
 * 检查项：manifest 引用能否解析、三个 HTML 有无内联脚本（MV3 CSP 会拦）、
 *        service worker 能否启动、各页面有无 runtime 异常、入口按钮能否唤起画像页。
 * 截图输出到 dev/shots/，失败退出码非 0。
 *
 * 关键坑（2026-12-11 实测）：
 *   1. Chrome 稳定版 159 起完全忽略 --load-extension（加 --enable-unsafe-extension-debugging 也无效），
 *      必须用 Chrome for Testing（Playwright 缓存里那份）。
 *   2. 扩展 ID = SHA256(realpath) 前 32 位 hex，每个字符映射 a–p。
 *      macOS 上 /tmp 是 /private/tmp 的软链，不取 realpath 算出来的 ID 打不开（报 ERR_BLOCKED）。
 *   3. --dump-dom 对 chrome-extension:// 页面返回空，必须走 CDP。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9411;

let fails = 0;
const ok = (m) => console.log('  PASS ' + m);
const bad = (m) => { fails++; console.log('  FAIL ' + m); };
const info = (m) => console.log('  ·    ' + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 找 Chrome for Testing ----------
function findChrome() {
  const env = process.env.CFT_BIN;
  if (env && fs.existsSync(env)) return env;
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (fs.existsSync(cache)) {
    for (const dir of fs.readdirSync(cache)) {
      if (!dir.startsWith('chromium-')) continue;
      for (const arch of ['chrome-mac-arm64', 'chrome-mac', 'chrome-mac-x64']) {
        const bin = path.join(cache, dir, arch, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
        if (fs.existsSync(bin)) return bin;
      }
    }
  }
  return null;
}

// 扩展 ID：SHA256(realpath) 前 32 hex → a–p
function extensionId(dir) {
  const real = fs.realpathSync(dir);
  const hex = require('crypto').createHash('sha256').update(real).digest('hex').slice(0, 32);
  return hex.split('').map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

// ---------- 静态检查 ----------
function staticChecks() {
  console.log('\n== 静态检查 ==');
  let mf;
  try {
    mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    ok('manifest.json 可解析 · version ' + mf.version);
  } catch (e) {
    bad('manifest.json 解析失败：' + e.message);
    return false;
  }

  const must = [];
  if (mf.background?.service_worker) must.push(mf.background.service_worker);
  (mf.content_scripts || []).forEach((cs) => (cs.js || []).concat(cs.css || []).forEach((f) => must.push(f)));
  if (mf.side_panel?.default_path) must.push(mf.side_panel.default_path);
  if (mf.options_ui?.page) must.push(mf.options_ui.page);
  if (mf.action?.default_popup) must.push(mf.action.default_popup);
  [mf.icons].filter(Boolean).forEach((s) => Object.values(s).forEach((f) => must.push(f)));
  const di = mf.action?.default_icon;
  if (typeof di === 'string') must.push(di);
  else if (di) Object.values(di).forEach((f) => must.push(f));

  const missing = must.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  if (missing.length) bad('manifest 引用了不存在的文件：' + missing.join(', '));
  else ok('manifest 的 ' + must.length + ' 处文件引用全部可解析');

  // HTML 里引用的本地资源 + MV3 CSP（内联脚本会被直接拦掉，页面静默不工作）
  const htmls = fs.readdirSync(ROOT).filter((f) => f.endsWith('.html'));
  for (const h of htmls) {
    const src = fs.readFileSync(path.join(ROOT, h), 'utf8');
    const refs = [...src.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/gi)]
      .map((m) => m[1]).filter((u) => !/^(https?:|data:|#|mailto:)/.test(u))
      .map((u) => u.split('?')[0].replace(/^\.\//, ''));
    const gone = refs.filter((f) => !fs.existsSync(path.join(ROOT, f)));
    if (gone.length) bad(h + ' 引用了不存在的文件：' + gone.join(', '));

    const inline = [...src.matchAll(/<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .filter((m) => m[1].trim().length);
    if (inline.length) bad(h + ' 有内联 <script>，会被 MV3 CSP 拦');
    const onAttr = [...src.matchAll(/\son(?:click|load|change|input|submit)\s*=\s*["']/gi)];
    if (onAttr.length) bad(h + ' 有内联事件属性 on*=');
    if (!inline.length && !onAttr.length) ok(h + ' 符合 MV3 CSP（无内联脚本/事件）');
  }

  // 测试桩不能进包
  const junk = fs.readdirSync(ROOT).filter((f) => /^(mock-chrome|.*-preview)\./.test(f));
  if (junk.length) bad('目录里有不该打包的文件：' + junk.join(', '));
  return true;
}

// ---------- CDP ----------
class Page {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.exc = []; this.errs = []; }
  static async open(url) {
    const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    const pg = new Page(ws);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pg.pending.has(m.id)) {
        const { res, rej } = pg.pending.get(m.id); pg.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        pg.exc.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        pg.errs.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      }
    };
    await pg.send('Runtime.enable');
    await pg.send('Page.enable');
    pg.targetId = t.id;
    return pg;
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
      if (r.ok) return await r.json();
    } catch {}
    await sleep(300);
  }
  throw new Error('CDP 未就绪');
}

(async () => {
  if (!staticChecks()) process.exit(1);

  const bin = findChrome();
  if (!bin) { console.log('\n  SKIP 找不到 Chrome for Testing（设 CFT_BIN 环境变量指向可执行文件）'); process.exit(fails ? 1 : 0); }
  info('Chrome: ' + bin);

  const EXT = extensionId(ROOT);
  const profile = path.join(os.tmpdir(), 'wb-verify-' + Date.now());
  info('扩展 ID: ' + EXT);
  info('临时 profile: ' + profile);

  const child = spawn(bin, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + profile,
    '--disable-extensions-except=' + ROOT,
    '--load-extension=' + ROOT,
    '--remote-debugging-port=' + PORT,
    'about:blank'
  ], { stdio: 'ignore', detached: false });

  const cleanup = () => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  };
  process.on('exit', cleanup);

  try {
    const v = await waitCdp();
    console.log('\n== 运行时检查（' + v.Browser + '）==');

    // service worker 必须自己起来，起不来等于采集和闹钟全废
    let sw = null;
    for (let i = 0; i < 12 && !sw; i++) {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      sw = list.find((t) => t.type === 'service_worker' && t.url.includes(EXT));
      if (!sw) await sleep(400);
    }
    if (sw) ok('service worker 已启动');
    else bad('service worker 未启动——扩展可能没被加载（用 Chrome for Testing）');

    // 逐页打开，检查渲染与异常
    const shots = path.join(__dirname, 'shots');
    fs.mkdirSync(shots, { recursive: true });
    const pages = [['options.html', '求职画像'], ['export.html', '岗位数据'], ['panel.html', null]];
    for (const [file, expectTitle] of pages) {
      const p = await Page.open(`chrome-extension://${EXT}/${file}`);
      await sleep(1600);
      const st = await p.eval(`({
        title: document.title,
        len: document.body ? document.body.innerText.trim().length : -1,
        bg: getComputedStyle(document.body).backgroundColor
      })`);
      if (st.len > 40) ok(file + ' 渲染正常（' + st.len + ' 字符，' + st.bg + '）');
      else bad(file + ' 几乎空白（' + st.len + ' 字符）——大概率 CSP 或脚本报错');
      if (expectTitle && st.title.indexOf(expectTitle) < 0) bad(file + ' 标题异常：' + st.title);

      if (p.exc.length || p.errs.length) {
        bad(file + ' 有 ' + p.exc.length + ' 个异常 / ' + p.errs.length + ' 条 error');
        p.exc.slice(0, 3).forEach((e) => console.log('         ' + String(e).split('\n')[0]));
        p.errs.slice(0, 3).forEach((e) => console.log('         ' + e));
      } else ok(file + ' 无运行时异常');

      const shot = await p.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(shots, file.replace('.html', '.png')), Buffer.from(shot.data, 'base64'));
      p.close();
      await fetch(`http://127.0.0.1:${PORT}/json/close/${p.targetId}`);
    }

    // 入口按钮：openOptionsPage 在已有页时是聚焦不是新建，所以要先清干净
    console.log('\n== 入口按钮 ==');
    const OPTIONS_URL = `chrome-extension://${EXT}/options.html`;
    const closeOptions = async () => {
      const list = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).filter((t) => t.url === OPTIONS_URL);
      for (const t of list) { try { await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`); } catch {} }
      await sleep(500);
      return list.length;
    };
    for (const file of ['panel.html', 'export.html']) {
      await closeOptions();
      const p = await Page.open(`chrome-extension://${EXT}/${file}`);
      await sleep(1300);
      const has = await p.eval(`!!document.getElementById('profileBtn')`);
      if (!has) { bad(file + ' 找不到 #profileBtn'); p.close(); continue; }
      await p.eval(`document.getElementById('profileBtn').click()`);
      await sleep(1600);
      const opened = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).filter((t) => t.url === OPTIONS_URL).length;
      if (opened > 0) ok(file + ' 的入口按钮能唤起画像页');
      else bad(file + ' 的入口按钮没反应');
      p.close();
    }
    info('截图 → ' + shots);
  } catch (e) {
    bad('运行时检查异常：' + e.message);
  }

  console.log('\n=== ' + (fails ? 'FAIL ' + fails : '全部通过') + ' ===');
  process.exit(fails ? 1 : 0);
})();
