#!/usr/bin/env node
/**
 * dev/test-collector-tab.js — 「把任务交给哪个 BOSS 标签页」单测（纯 Node，mock chrome）
 *
 * 覆盖：标签页排序、跳过安全验证页、消息无应答时补注入再试、换下一个标签页、
 * 全失败时的错误文案、页面加载中等待不误注入。
 *
 * 跑法：node dev/test-collector-tab.js
 */

const CT = require('../collector-tab.js');

let fails = 0;
let count = 0;
const ok = (m) => { count++; console.log('  PASS ' + m); };
const bad = (m, extra) => { count++; fails++; console.log('  FAIL ' + m + (extra ? ' → ' + extra : '')); };
const eq = (label, got, want) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a === b) ok(label + ' = ' + b);
  else bad(label, 'got ' + a + ' want ' + b);
};

function tab(id, extra) {
  return Object.assign({
    id: id,
    url: 'https://www.zhipin.com/web/geek/job',
    active: false,
    status: 'complete',
    discarded: false,
    lastAccessed: 1000 + id
  }, extra || {});
}

// 可编程的 chrome mock：
//   tabs.sendMessage(tabId, msg) 的行为由 handlers[tabId] 决定：
//     'ok:reply' → 返回 reply；'throw' → 拒绝；'throw-then-ok' → 首次拒绝、补注入后成功
function mockChrome(config) {
  const state = {
    query: config.query || [],
    get: config.get || {},
    injected: [],
    sent: [],
    injectionAttempt: 0,
    failInject: config.failInject || {}
  };
  const handlers = config.handlers || {};
  const chrome = {
    tabs: {
      query: async () => state.query,
      get: async (id) => state.get[id] || { id: id, status: 'complete' },
      sendMessage: async (id, msg) => {
        state.sent.push({ id: id, msg: msg });
        const h = handlers[id];
        if (typeof h === 'function') return h(state, msg);
        if (h === 'ok') return { started: true };
        throw new Error('Could not establish connection. Receiving end does not exist.');
      }
    },
    scripting: {
      executeScript: async (arg) => {
        state.injectionAttempt++;
        const id = arg.target.tabId;
        if (arg.files) state.injected.push({ id: id, files: arg.files, world: arg.world || '' });
        if (state.failInject[id]) throw new Error('Cannot access contents of the page');
        // 补注入后让这个标签页的后续消息可以成功
        if (handlers[id] === 'dead') handlers[id] = 'ok';
      }
    }
  };
  return { chrome: chrome, state: state };
}

(async () => {
  console.log('\n== 1. isGate：安全验证页识别 ==');
  {
    eq('security.html', CT.isGate('https://www.zhipin.com/web/passport/zp/security.html?callbackUrl=x'), true);
    eq('verify.html', CT.isGate('https://www.zhipin.com/web/passport/zp/verify.html'), true);
    eq('_security_check 参数', CT.isGate('https://www.zhipin.com/web/geek/job?_security_check=1'), true);
    eq('普通列表页', CT.isGate('https://www.zhipin.com/web/geek/job?query=java'), false);
    eq('空值', CT.isGate(''), false);
  }

  console.log('\n== 2. sortTabs：上次跑任务的页 → 活动页 → 最近访问 ==');
  {
    const list = [
      tab(1, { active: true, lastAccessed: 5000 }),
      tab(2, { active: false, lastAccessed: 9000 }),
      tab(3, { active: false, lastAccessed: 100 })
    ];
    const sorted = CT.sortTabs(list, [3]);
    eq('顺序', sorted.map((t) => t.id), [3, 1, 2]);
    eq('不修改入参', list.map((t) => t.id), [1, 2, 3]);
    eq('无 lastIds 时活动页优先', CT.sortTabs(list, []).map((t) => t.id), [1, 2, 3]);
  }

  console.log('\n== 3. scan：过滤非 BOSS / 丢弃页，安全验证页单独计数 ==');
  {
    const { chrome } = mockChrome({
      query: [
        tab(1, { url: 'chrome-extension://abc/export.html', active: true }),
        tab(2, { url: 'https://www.zhipin.com/web/geek/job' }),
        tab(3, { url: 'https://www.zhipin.com/web/passport/zp/security.html' }),
        tab(4, { url: 'https://www.zhipin.com/web/geek/job', discarded: true }),
        tab(5, { url: 'https://example.com/' })
      ]
    });
    const found = await CT.scan(chrome, []);
    eq('可用页', found.tabs.map((t) => t.id), [2]);
    eq('验证页数', found.gates, 1);
  }

  console.log('\n== 4. send：没页 / 只有验证页 的报错 ==');
  {
    const { chrome } = mockChrome({ query: [tab(1, { url: 'chrome-extension://abc/export.html' })] });
    const res = await CT.send(chrome, { action: 'validate' });
    eq('没有 BOSS 页 code', res.code, 'no-tab');
    if (/没有可用的 BOSS 页面/.test(res.error)) ok('文案提示先开 BOSS 页');
    else bad('文案不对', res.error);
  }
  {
    const { chrome } = mockChrome({
      query: [tab(3, { url: 'https://www.zhipin.com/web/passport/zp/security.html' })]
    });
    const res = await CT.send(chrome, { action: 'validate' });
    eq('只有验证页 code', res.code, 'gate');
    if (/安全验证/.test(res.error)) ok('文案提示安全验证页');
    else bad('文案不对', res.error);
  }

  console.log('\n== 5. 最后一个标签页（扩展重载后失联）：补注入 → 重试成功 ==');
  {
    const handlers = { 2: 'dead' };
    const { chrome, state } = mockChrome({
      query: [tab(2)],
      handlers: handlers
    });
    // 模拟补注入后开始应答
    handlers[2] = (st) => {
      if (!st.injected.length) throw new Error('Could not establish connection. Receiving end does not exist.');
      return { started: true, total: 5 };
    };
    const res = await CT.send(chrome, { action: 'validate', tasks: [] }, { maxPolls: 0 });
    if (res.reply && res.reply.started) ok('补注入后拿到回执');
    else bad('没拿到回执', JSON.stringify(res));
    eq('命中标签页', res.tab.id, 2);
    eq('注入文件', state.injected.map((x) => x.files), [['interceptor.js'], ['company-intro.js', 'chat-watch.js', 'competitive.js', 'content.js']]);
    eq('主世界 token 桥', state.injected[0].world, 'MAIN');
    eq('第一次失败 + 补注入后重试 = 2 次投递', state.sent.length, 2);
  }

  console.log('\n== 6. 第一个标签页彻底死掉 → 换下一个活着的 ==');
  {
    const handlers = { 1: 'dead', 2: 'ok' };
    const { chrome, state } = mockChrome({
      query: [tab(1, { active: true }), tab(2)],
      handlers: handlers,
      failInject: { 1: true }
    });
    const res = await CT.send(chrome, { action: 'validate' }, { maxPolls: 0 });
    if (res.reply && res.tab && res.tab.id === 2) ok('换到第二个标签页成功');
    else bad('没有换页', JSON.stringify(res));
    eq('对 tab1 尝试了注入', Array.from(new Set(state.injected.map((x) => x.id))), [1]);
    eq('两个页都投递过', state.sent.map((x) => x.id), [1, 2]);
  }

  console.log('\n== 7. 内容脚本明确拒绝（任务已在跑）→ 直接返回，不再烦其它页 ==');
  {
    const handlers = {
      1: () => ({ started: false, reason: '校验任务已经在跑' }),
      2: 'ok'
    };
    const { chrome, state } = mockChrome({
      query: [tab(1, { active: true }), tab(2)],
      handlers: handlers
    });
    const res = await CT.send(chrome, { action: 'validate' }, { maxPolls: 0 });
    eq('回执原样返回', res.reply, { started: false, reason: '校验任务已经在跑' });
    eq('只问了第一个页', state.sent.map((x) => x.id), [1]);
  }

  console.log('\n== 8. 全部失败：报错里带尝试页数，并保留底层错误 ==');
  {
    const handlers = { 1: 'dead', 2: 'dead' };
    const { chrome } = mockChrome({
      query: [tab(1), tab(2)],
      handlers: handlers,
      failInject: { 1: true, 2: true }
    });
    const res = await CT.send(chrome, { action: 'validate' }, { maxPolls: 0 });
    eq('code', res.code, 'not-ready');
    if (/试了 2 个标签页/.test(res.error) && /刷新/.test(res.error)) ok('文案带页数与刷新提示');
    else bad('文案不对', res.error);
    if (/Receiving end does not exist/.test(res.detail || '')) ok('detail 保留底层报错');
    else bad('detail 丢了', res.detail);
  }

  console.log('\n== 9. 页面还在加载：等 complete 后再投递，不急着注入 ==');
  {
    let status = 'loading';
    const handlers = {
      1: () => {
        if (status === 'loading') throw new Error('Could not establish connection. Receiving end does not exist.');
        return { started: true };
      }
    };
    const { chrome, state } = mockChrome({
      query: [tab(1, { status: 'loading' })],
      handlers: handlers,
      get: {}
    });
    // 两次 poll 后变成 complete
    let gets = 0;
    chrome.tabs.get = async (id) => {
      gets += 1;
      if (gets >= 2) status = 'complete';
      return { id: id, status: status };
    };
    const res = await CT.send(chrome, { action: 'validate' }, { pollMs: 5, maxPolls: 10 });
    if (res.reply && res.reply.started) ok('加载完后投递成功');
    else bad('没成功', JSON.stringify(res));
    eq('没有多余注入', state.injected.length, 0);
  }

  console.log('\n== 10. 旧接口：无 tabs.query 权限异常时降级为 no-tab ==');
  {
    const chrome = { tabs: { query: async () => { throw new Error('no permission'); } } };
    const res = await CT.send(chrome, { action: 'validate' });
    eq('code', res.code, 'no-tab');
  }

  console.log('\n' + (fails === 0 ? `ALL PASS (${count})` : `FAILED ${fails}/${count}`));
  if (fails) process.exit(1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
