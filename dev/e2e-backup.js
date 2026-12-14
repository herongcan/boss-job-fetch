#!/usr/bin/env node
/**
 * dev/e2e-backup.js — 备份/恢复端到端验证
 *
 * 验的是真实浏览器里的完整闭环：点「导出备份」真的落下一个文件 → 清空数据 →
 * 把那个文件喂回 file input → storage 里的岗位、评分、画像原样回来。
 *
 * 中间有几段只能真机测，单测替不了：
 *   - blob URL + anchor.download 在扩展页里会不会被拦
 *   - DOM.setFileInputFiles 触发的 change 能否读到 file.text()
 *   - 恢复后 storage 的实际字节数与配额
 *
 * 跑法：node dev/e2e-backup.js [扩展目录]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const PORT = 9415;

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
    await cdp.send('DOM.enable');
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
  // 给文件输入框塞文件：绕不过真实文件，只能用 CDP 的文件注入
  async setFile(selector, filePath) {
    const doc = await this.send('DOM.getDocument', { depth: -1 });
    const node = await this.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: selector });
    if (!node.nodeId) throw new Error('找不到 ' + selector);
    await this.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [filePath] });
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

const PROFILE = {
  titles: ['Java 后端'], city: '深圳', districts: ['南山区'],
  salaryMin: 25, salaryMax: 40, years: 8, education: '本科',
  coreSkills: ['Java', 'Spring Boot', 'MySQL', 'Redis'], excludes: ['外包']
};

function makeJobs(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: 'bk-' + (i + 1),
    title: 'Java 后端开发工程师 ' + (i + 1),
    company: '某科技' + (i + 1),
    salary: '30-45K',
    salaryMin: 30,
    salaryMax: 45,
    salaryStatus: 'ok',
    location: '深圳·南山区',
    experience: '5-10年',
    education: '本科',
    skills: ['Java', 'Spring Boot', 'MySQL'],
    // 一半有详情，用来验证合并时「有详情优先」的取舍
    description: i % 2 === 0 ? '负责后端系统设计与开发，熟悉 Java、Spring Boot、MySQL、Redis' : '',
    crawlTime: '2026-12-01 10:00'
  }));
}

function makeScores(jobs, version) {
  const scores = {};
  jobs.forEach((job, i) => {
    scores[job.id] = i % 3 === 0
      ? { v: version, score: 86, verdict: 'strong', by: 'ai', dims: { dir: 22, skill: 36, level: 13, hard: 15 } }
      : { v: version, score: 62, verdict: 'partial', by: 'rule', dims: { dir: 18, skill: 22, level: 12, hard: 10 } };
  });
  return scores;
}

(async () => {
  const bin = findChrome();
  if (!bin) { console.log('SKIP 找不到 Chrome for Testing'); process.exit(0); }

  const EXT = extensionId(ROOT);
  const profileDir = path.join(os.tmpdir(), 'wb-e2e-backup-' + Date.now());
  const dlDir = path.join(os.tmpdir(), 'wb-e2e-dl-' + Date.now());
  fs.mkdirSync(dlDir, { recursive: true });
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
    try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  };
  process.on('exit', cleanup);

  try {
    const v = await waitCdp();
    console.log('\n== 运行时（' + v.Browser + '）==');

    // 下载目录要挂在 browser 级连接上，页面级 session 管不了
    const browserCdp = await Cdp.connect(v.webSocketDebuggerUrl);
    await browserCdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow', downloadPath: dlDir, eventsEnabled: true
    });

    const JOBS = makeJobs(8);
    const page = await Cdp.openPage(`chrome-extension://${EXT}/export.html`);
    await sleep(1500);
    await page.eval(`(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        jobs: ${JSON.stringify(JOBS)},
        scores: ${JSON.stringify(makeScores(JOBS, 3))},
        profile: ${JSON.stringify(PROFILE)},
        profileVersion: 3,
        favorites: { 'bk-2': 1764556800000, 'bk-4': 1764556900000 }
      });
      return true;
    })()`);
    await page.send('Page.reload');
    await sleep(1800);

    console.log('\n== 1. 导出备份 ==');
    const uiReady = await page.eval(`({
      backup: !!document.getElementById('btnBackup'),
      restore: !!document.getElementById('btnRestore'),
      rows: document.querySelectorAll('tbody tr[data-row]').length
    })`);
    if (uiReady.backup && uiReady.restore) ok('工具栏出现「导出备份 / 导入备份」');
    else bad('备份按钮没渲染', JSON.stringify(uiReady));
    if (uiReady.rows === 8) ok('表格铺出 8 行');
    else bad('行数不对', 'rows=' + uiReady.rows);

    await page.eval(`document.getElementById('btnBackup').click()`);
    let file = null;
    for (let i = 0; i < 30; i++) {
      const names = fs.readdirSync(dlDir).filter((n) => n.endsWith('.json'));
      if (names.length) {
        const p = path.join(dlDir, names[0]);
        const a = fs.statSync(p).size;
        await sleep(250);
        if (fs.statSync(p).size === a && a > 0) { file = p; break; }
      }
      await sleep(200);
    }
    if (file) ok('备份文件已落盘：' + path.basename(file) + '（' + Math.round(fs.statSync(file).size / 1024) + ' KB）');
    else bad('没有产生备份文件');

    if (file) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw.schema === 'boss-job-fetch/backup') ok('文件带 schema 标记');
      else bad('schema 不对', raw.schema);
      if (raw.jobs.length === 8) ok('备份里 8 条岗位');
      else bad('岗位数不对', raw.jobs.length);
      if (Object.keys(raw.scores).length === 8) ok('备份里 8 条评分');
      else bad('评分数不对', Object.keys(raw.scores).length);
      const ai = Object.values(raw.scores).filter((s) => s.by === 'ai').length;
      if (ai === 3) ok('其中 AI 精判 3 条（付费结果也进了备份）');
      else bad('AI 分数不对', ai);
      if (raw.profile && raw.profileVersion === 3) ok('画像与版本号一并备份');
      else bad('画像/版本丢了', JSON.stringify({ p: !!raw.profile, v: raw.profileVersion }));
      if (!raw.provider) ok('不含 provider（API Key 没落盘）');
      else bad('备份里混进了 provider');
      // 收藏是独立键，不写进 job，所以必须单独确认它进了文件
      const favCount = raw.favorites ? Object.keys(raw.favorites).length : -1;
      if (favCount === 2) ok('收藏也进了备份：2 条');
      else bad('收藏没进备份', favCount === -1 ? '没有 favorites 字段' : favCount);
    }

    console.log('\n== 2. 清空数据 ==');
    await page.eval(`document.getElementById('btnClear').click()`);
    await sleep(200);
    await page.eval(`document.getElementById('btnClear').click()`);
    await sleep(1200);
    const cleared = await page.eval(`(async () => {
      const st = await chrome.storage.local.get(['jobs', 'scores', 'profile', 'favorites']);
      return {
        jobs: Array.isArray(st.jobs) ? st.jobs.length : -1,
        hasScores: !!st.scores,
        hasProfile: !!st.profile,
        favorites: st.favorites ? Object.keys(st.favorites).length : 0,
        toast: document.getElementById('toast').textContent,
        empty: !!document.querySelector('.empty')
      };
    })()`);
    if (cleared.jobs === -1 || cleared.jobs === 0) ok('岗位已清空');
    else bad('岗位还在', 'count=' + cleared.jobs);
    if (!cleared.hasScores) ok('评分跟着一起清掉了（不留孤儿记录）');
    else bad('scores 仍残留');
    if (cleared.hasProfile) ok('画像保留（清的是数据，不是身份）');
    else bad('画像被误删');
    // 清空不清收藏：岗位是爬来的、评分是买的，收藏是用户自己点的
    if (cleared.favorites === 2) ok('收藏保留（清的是岗位与评分）');
    else bad('收藏被误清', cleared.favorites);
    if (/导入备份/.test(cleared.toast)) ok('清空提示里指了恢复路径：' + cleared.toast.trim());
    else bad('清空提示没提恢复', cleared.toast);

    // 清空后又收了一条：合并时它该留下，覆盖时才该被清掉——正好验两条分支
    await page.eval(`(async () => {
      const st = await chrome.storage.local.get('favorites');
      await chrome.storage.local.set({
        favorites: Object.assign({}, st.favorites, { 'bk-7': 1764556999000 })
      });
      return true;
    })()`);
    await sleep(400);

    console.log('\n== 3. 选文件后预览 ==');
    await page.setFile(`#backupFile`, file);
    await sleep(900);
    const preview = await page.eval(`({
      hidden: document.getElementById('restoreBox').hidden,
      meta: document.getElementById('restoreMeta').textContent,
      note: document.getElementById('restoreNote').textContent,
      mode: document.getElementById('restoreMode').value,
      confirm: document.getElementById('restoreConfirm').textContent,
      confirmClass: document.getElementById('restoreConfirm').className,
      disabled: document.getElementById('restoreConfirm').disabled
    })`);
    if (!preview.hidden) ok('选完文件弹出恢复预览，还没写任何数据');
    else bad('预览区没出现');
    if (/8 条/.test(preview.note)) ok('预览写明岗位数：' + preview.note.slice(0, 40) + '…');
    else bad('预览没写岗位数', preview.note);
    if (/AI 精判 3/.test(preview.note)) ok('预览说明会带回 3 条 AI 精判');
    else bad('没提 AI 精判', preview.note);
    if (/收藏 2 条/.test(preview.note)) ok('预览写明备份里有 2 条收藏');
    else bad('没提收藏数', preview.note);
    if (preview.mode === 'merge') ok('默认合并而不是覆盖');
    else bad('默认模式不对', preview.mode);
    if (preview.confirm === '确认恢复' && /primary/.test(preview.confirmClass)) ok('合并模式下按钮是常规色');
    else bad('按钮状态不对', preview.confirm + ' / ' + preview.confirmClass);
    if (!preview.disabled) ok('配额足够，确认按钮可用');
    else bad('确认按钮被禁用');

    // 留一张预览态截图，UI 回归时肉眼能快速比对
    const shotDir = path.join(__dirname, 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    const shot = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'restore-preview.png'), Buffer.from(shot.data, 'base64'));
    info('预览截图 → dev/shots/restore-preview.png');

    // 浅色主题也看一眼：面板用的是 CSS 变量，漏一个硬编码颜色就会在浅色下露馅
    await page.eval(`document.getElementById('themeBtn').click()`);
    await sleep(400);
    const lightShot = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, 'restore-preview-light.png'), Buffer.from(lightShot.data, 'base64'));
    const lightTheme = await page.eval(`document.documentElement.dataset.theme`);
    if (lightTheme === 'light') ok('浅色主题下预览区截图已生成');
    else bad('主题没切换', lightTheme);
    await page.eval(`document.getElementById('themeBtn').click()`);
    await sleep(300);

    console.log('\n== 4. 切到覆盖模式 ==');
    await page.eval(`(() => {
      const sel = document.getElementById('restoreMode');
      sel.value = 'replace';
      sel.dispatchEvent(new Event('change'));
    })()`);
    await sleep(300);
    const replaceView = await page.eval(`({
      note: document.getElementById('restoreNote').textContent,
      confirm: document.getElementById('restoreConfirm').textContent,
      confirmClass: document.getElementById('restoreConfirm').className
    })`);
    if (replaceView.confirm === '覆盖并恢复') ok('按钮文案切成「覆盖并恢复」');
    else bad('文案没切', replaceView.confirm);
    if (/danger/.test(replaceView.confirmClass)) ok('覆盖模式下按钮转成危险色（和「清空数据」同一套视觉）');
    else bad('没有危险色', replaceView.confirmClass);
    if (/移除/.test(replaceView.note)) ok('预览写明会移除多少条');
    else bad('没写移除数量', replaceView.note);
    const favWarn = /清掉本地多出来的 1 条收藏/.test(replaceView.note);
    if (favWarn) ok('覆盖会清掉本地后收的那条收藏，预览有警告');
    else bad('没警告收藏会被清', replaceView.note);

    // 切回合并，验证真恢复
    await page.eval(`(() => {
      const sel = document.getElementById('restoreMode');
      sel.value = 'merge';
      sel.dispatchEvent(new Event('change'));
    })()`);
    await sleep(200);

    console.log('\n== 5. 确认恢复 ==');
    await page.eval(`document.getElementById('restoreConfirm').click()`);
    await sleep(1600);
    const restored = await page.eval(`(async () => {
      const st = await chrome.storage.local.get(['jobs', 'scores', 'profile', 'profileVersion', 'favorites']);
      const scores = st.scores || {};
      const ai = Object.keys(scores).filter((k) => scores[k].by === 'ai').length;
      const favs = st.favorites || {};
      return {
        jobs: (st.jobs || []).length,
        scores: Object.keys(scores).length,
        ai: ai,
        version: st.profileVersion,
        hasProfile: !!st.profile,
        rows: document.querySelectorAll('tbody tr[data-row]').length,
        boxHidden: document.getElementById('restoreBox').hidden,
        favCount: Object.keys(favs).length,
        favKeptLocal: favs['bk-7'] === 1764556999000,
        toast: document.getElementById('toast').textContent
      };
    })()`);
    if (restored.jobs === 8) ok('岗位回来了：8 条');
    else bad('岗位数不对', restored.jobs);
    if (restored.scores === 8 && restored.ai === 3) ok('评分回来了：8 条，其中 AI 精判 3 条');
    else bad('评分不对', JSON.stringify({ s: restored.scores, ai: restored.ai }));
    if (restored.version === 3 && restored.hasProfile) ok('画像版本 v3 一起回来（分数才有意义）');
    else bad('画像版本不对', restored.version);
    if (restored.rows === 8) ok('表格立即重渲染出 8 行');
    else bad('表格没刷新', 'rows=' + restored.rows);
    // 合并 = 并集：备份的 2 条回来，本地后收的 bk-7 也还在
    if (restored.favCount === 3) ok('收藏按并集合并：备份 2 条 + 本地 1 条 = 3 条');
    else bad('收藏数不对', restored.favCount);
    if (restored.favKeptLocal) ok('本地后收的那条收藏时间戳原样保留');
    else bad('本地收藏被改或丢了');
    if (restored.boxHidden) ok('恢复完自动收起预览区');
    else bad('预览区还开着');
    if (/已恢复/.test(restored.toast)) ok('toast 报告结果：' + restored.toast.trim());
    else bad('toast 没报告', restored.toast);

    console.log('\n== 6. 版本不一致时不带分数 ==');
    await page.eval(`(async () => {
      await chrome.storage.local.set({ profileVersion: 9 });
      return true;
    })()`);
    await sleep(600);
    await page.setFile(`#backupFile`, file);
    await sleep(800);
    const mismatch = await page.eval(`document.getElementById('restoreNote').textContent`);
    if (/不一致|未导入/.test(mismatch)) ok('预览就提示版本对不上、分数不导入');
    else bad('没有版本警告', mismatch.slice(0, 80));
    if (/v9/.test(mismatch) && /v3/.test(mismatch)) ok('两个版本号都写出来了（v9 / v3）');
    else bad('版本号不清楚', mismatch.slice(0, 80));
    await page.eval(`document.getElementById('restoreCancel').click()`);
    await sleep(200);
    const cancelled = await page.eval(`document.getElementById('restoreBox').hidden`);
    if (cancelled) ok('取消后预览区收起，数据没动');
    else bad('取消无效');

    console.log('\n== 7. 坏文件要说人话 ==');
    const badFile = path.join(dlDir, 'not-a-backup.json');
    fs.writeFileSync(badFile, '{"hello":"world"}');
    await page.setFile(`#backupFile`, badFile);
    await sleep(700);
    const badState = await page.eval(`({
      toast: document.getElementById('toast').textContent,
      hidden: document.getElementById('restoreBox').hidden
    })`);
    if (/不是可用的备份/.test(badState.toast)) ok('toast 说清「这不是可用的备份」：' + badState.toast.slice(0, 40) + '…');
    else bad('报错不清楚', badState.toast);
    if (badState.hidden) ok('坏文件不弹预览区，不会误操作');
    else bad('坏文件也弹了预览');

    console.log('\n== 8. 兼容「下载 JSON」的裸数组 ==');
    const jobsOnly = path.join(dlDir, 'boss_jobs_20261211_1500.json');
    fs.writeFileSync(jobsOnly, JSON.stringify(JOBS.slice(0, 3)));
    await page.setFile(`#backupFile`, jobsOnly);
    await sleep(800);
    const jobsOnlyView = await page.eval(`({
      hidden: document.getElementById('restoreBox').hidden,
      note: document.getElementById('restoreNote').textContent
    })`);
    if (!jobsOnlyView.hidden) ok('裸数组也能拿来恢复岗位');
    else bad('裸数组被拒了');
    if (/只有岗位/.test(jobsOnlyView.note)) ok('明确说明这份文件不含评分与画像');
    else bad('没说明缺什么', jobsOnlyView.note.slice(0, 60));
    await page.eval(`document.getElementById('restoreCancel').click()`);

    browserCdp.close();
    page.close();
  } catch (error) {
    bad('执行中断：' + ((error && error.message) || error));
  }

  console.log('');
  if (fails === 0) {
    console.log('全部通过');
    process.exit(0);
  }
  console.log(fails + ' 项失败');
  process.exit(1);
})();
