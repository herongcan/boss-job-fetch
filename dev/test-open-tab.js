#!/usr/bin/env node
/**
 * dev/test-open-tab.js — open-tab.js 的窗口选择逻辑单测
 *
 * 这里专测真机测不到的分支：无痕上下文里 getCurrent 返回了普通窗口（这正是
 * 「无痕里点还跑到普通窗口」的可能成因），要能被识别出来并改选无痕窗口。
 * 无痕权限脚本开不了，所以只能用假 chrome 把各分支摆出来。
 *
 * 跑法：node dev/test-open-tab.js
 */

const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'open-tab.js'), 'utf8');

let fails = 0;
const ok = (m) => console.log('  PASS ' + m);
const bad = (m, extra) => { fails++; console.log('  FAIL ' + m + (extra ? ' → ' + extra : '')); };
const eq = (label, got, want) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a === b) ok(`${label} = ${b}`);
  else bad(label, `got ${a} want ${b}`);
};

// 造一个假 chrome：只实现我们真的会调的那几个方法
function makeChrome(spec) {
  const windows = spec.windows || [];
  const api = {
    extension: { inIncognitoContext: !!spec.incognito },
    tabs: {
      getCurrent: async () => {
        if (spec.currentTab === 'throw') throw new Error('no tab');
        return spec.currentTab === undefined ? undefined : { windowId: spec.currentTab };
      },
      create: async () => ({ id: 999 })
    },
    windows: {
      get: async (id) => {
        if (spec.getThrows && spec.getThrows.includes(id)) throw new Error('no window');
        const hit = windows.find((w) => w.id === id);
        if (!hit) throw new Error('no window ' + id);
        return hit;
      },
      getCurrent: async () => {
        if (spec.getCurrentThrows) throw new Error('incognito denied');
        const hit = windows.find((w) => w.id === spec.currentWindow);
        if (!hit) throw new Error('no window');
        return hit;
      },
      getLastFocused: async () => {
        if (spec.lastFocused === undefined) throw new Error('no focus');
        const hit = windows.find((w) => w.id === spec.lastFocused);
        if (!hit) throw new Error('no window');
        return hit;
      },
      getAll: async () => windows
    }
  };
  return api;
}

async function run(name, spec) {
  const win = {};
  const chrome = makeChrome(spec);
  new Function('window', 'chrome', SRC)(win, chrome);
  const picked = await win.OpenTab.pickWindowId();
  return picked;
}

(async () => {
  console.log('\n== 1. 普通窗口：沿用当前窗口 ==');
  let r = await run('normal', {
    windows: [{ id: 1, incognito: false }, { id: 2, incognito: true }],
    currentWindow: 1
  });
  eq('选中窗口', r.id, 1);
  eq('是否无痕上下文', r.wantIncognito, false);

  console.log('\n== 2. 无痕里 getCurrent 返回普通窗口：必须拒绝并改选 ==');
  r = await run('incog-wrong-current', {
    incognito: true,
    windows: [{ id: 1, incognito: false }, { id: 2, incognito: true }],
    currentWindow: 1,
    lastFocused: 2
  });
  eq('选中窗口', r.id, 2);
  eq('是否无痕上下文', r.wantIncognito, true);
  const sawReject = (r.seen || []).some((s) => s.indexOf('current=#1(普通)') === 0);
  if (sawReject) ok('过程里留下了「当前窗口是普通窗口」的记录');
  else bad('没记录拒绝原因', JSON.stringify(r.seen));

  console.log('\n== 3. 无痕里 getCurrent 直接抛错：退到最后聚焦窗口 ==');
  r = await run('incog-throw', {
    incognito: true,
    windows: [{ id: 2, incognito: true }],
    currentWindow: 2,
    getCurrentThrows: true,
    lastFocused: 2
  });
  eq('选中窗口', r.id, 2);

  console.log('\n== 4. 无痕里前三条全废：扫窗口列表找无痕窗口 ==');
  r = await run('incog-scan', {
    incognito: true,
    windows: [{ id: 1, incognito: false }, { id: 5, incognito: true }],
    currentWindow: 1
  });
  eq('选中窗口', r.id, 5);

  console.log('\n== 5. 无痕上下文但一个无痕窗口都看不见（没授权）：宁可不指定 ==');
  r = await run('incog-no-access', {
    incognito: true,
    windows: [{ id: 1, incognito: false }],
    currentWindow: 1
  });
  eq('选中窗口', r.id, null);
  eq('是否无痕上下文', r.wantIncognito, true);

  console.log('\n== 6. 数据页有 tab：优先用它自己的 windowId ==');
  r = await run('tab-first', {
    incognito: true,
    windows: [{ id: 3, incognito: true }, { id: 8, incognito: true }],
    currentTab: 8,
    currentWindow: 3,
    lastFocused: 3
  });
  eq('选中窗口', r.id, 8);

  console.log('\n== 7. windows.get 取不到详情：不迷信任何一路 ==');
  r = await run('get-throws', {
    windows: [{ id: 1, incognito: false }],
    currentWindow: 1,
    getThrows: [1]
  });
  eq('选中窗口', r.id, null);

  console.log('\n' + (fails === 0 ? '全部通过' : fails + ' 项失败'));
  process.exit(fails === 0 ? 0 : 1);
})();
