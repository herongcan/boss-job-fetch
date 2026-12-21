#!/usr/bin/env node
/**
 * dev/test-chat-watch.js — 新消息提醒纯逻辑单测（chat-watch.js，纯 Node）
 *
 * 覆盖：关键词解析/过滤、首轮基线不补弹、未读增加/预览变化判定、新会话、
 * 跨来源去重（列表 + 当前打开会话）、通知文案与角标文案。
 *
 * 跑法：node dev/test-chat-watch.js
 */

const CW = require('../chat-watch.js');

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

console.log('\n== normalizeKeywords / normalizeConfig ==');
eq('中文逗号/顿号/分号/空格分隔', CW.normalizeKeywords('面试, 简历、电话；复试 面试'), ['面试', '简历', '电话', '复试']);
eq('数组输入去空去重（忽略大小写）', CW.normalizeKeywords([' Java ', 'java', '', 'MySQL']), ['Java', 'MySQL']);
eq('单条超长截到 24 字', CW.normalizeKeywords(['a'.repeat(40)])[0].length, 24);
eq('最多 30 个关键词', CW.normalizeKeywords(Array.from({ length: 40 }, (_, i) => 'k' + i)).length, 30);
eq('非数组非字符串 → 空', CW.normalizeKeywords(123), []);
eq('空配置默认开启', CW.normalizeConfig(undefined), { enabled: true, keywords: [] });
eq('enabled=false 保留', CW.normalizeConfig({ enabled: false }), { enabled: false, keywords: [] });
eq('配置里的关键词被规范化', CW.normalizeConfig({ enabled: true, keywords: '面试,面试' }), { enabled: true, keywords: ['面试'] });

console.log('\n== filterEvents ==');
const ev1 = { key: 'k1', name: '刘女士', company: '测试科技', preview: '方便明天面试吗？', unread: 1, delta: 1 };
const ev2 = { key: 'k2', name: '王先生', company: '另一家公司', preview: '你好，看一下简历', unread: 1, delta: 1 };
eq('关闭总开关 → 全滤掉', CW.filterEvents([ev1, ev2], { enabled: false, keywords: [] }), []);
eq('无关键词 → 全部放行', CW.filterEvents([ev1, ev2], { enabled: true, keywords: [] }).length, 2);
eq('关键词命中预览', CW.filterEvents([ev1, ev2], { enabled: true, keywords: ['面试'] }).map((e) => e.key), ['k1']);
eq('关键词命中姓名', CW.filterEvents([ev1, ev2], { enabled: true, keywords: ['王先生'] }).map((e) => e.key), ['k2']);
eq('关键词命中公司', CW.filterEvents([ev1, ev2], { enabled: true, keywords: ['另一家'] }).map((e) => e.key), ['k2']);
eq('英文关键词忽略大小写', CW.filterEvents([{ key: 'k', name: 'HR', company: '', preview: 'hello JAVA' }], { enabled: true, keywords: ['java'] }).length, 1);
eq('没命中 → 空', CW.filterEvents([ev1], { enabled: true, keywords: ['不合适'] }).length, 0);

console.log('\n== diffRows ==');
const row = (key, unread, preview, name) => ({ key: key, name: name || '刘女士', company: '测试科技', preview: preview == null ? '你好' : preview, unread: unread });
eq('prev 为 null（未建基线）→ 不补弹', CW.diffRows(null, [row('a', 3, '历史未读')]), []);
eq('prev=[] 后首次出现带未读的会话 → new 事件', CW.diffRows([], [row('a', 2, '在吗')]).map((e) => [e.reason, e.delta, e.unread]), [['new', 2, 2]]);
eq('新会话没有未读 → 不提醒', CW.diffRows([], [row('a', 0, '我发的')]), []);
eq('新会话有未读但预览为空 → 仍提醒（文案兜底）', CW.diffRows([], [row('a', 1, '')]).map((e) => e.reason), ['new']);
eq('完全没变化 → 无事件', CW.diffRows([row('a', 1, '你好')], [row('a', 1, '你好')]), []);
eq('未读 1→3 → unread 事件 delta=2', CW.diffRows([row('a', 1, '你好')], [row('a', 3, '你好')]).map((e) => [e.reason, e.delta, e.unread]), [['unread', 2, 3]]);
eq('未读 0→1 且预览变化 → unread 事件', CW.diffRows([row('a', 0, '我发的')], [row('a', 1, 'HR 新回复')]).map((e) => [e.reason, e.delta]), [['unread', 1]]);
eq('未读不变但预览变了（仍有未读）→ preview 事件', CW.diffRows([row('a', 1, '旧预览')], [row('a', 1, '新预览')]).map((e) => [e.reason, e.preview]), [['preview', '新预览']]);
eq('未读 0 且预览变化（自己发的消息）→ 不提醒', CW.diffRows([row('a', 0, '旧')], [row('a', 0, '新')]), []);
eq('未读减少（已读）→ 不提醒', CW.diffRows([row('a', 3, '你好')], [row('a', 0, '你好')]), []);
eq('会话被移除 → 不提醒', CW.diffRows([row('a', 1, '你好')], []), []);
eq('另一会话冒出新未读 → 只报它', CW.diffRows([row('a', 1, '你好'), row('b', 0, '旧')], [row('a', 1, '你好'), row('b', 1, '新消息')]).map((e) => e.key), ['b']);
eq('同一 key 重复只取第一条', CW.diffRows([], [row('a', 1, 'x'), row('a', 2, 'y')]).length, 1);
eq('事件带 source 默认 list', CW.diffRows([], [row('a', 1, 'x')])[0].source, 'list');
eq('事件预览截到 200 字', CW.diffRows([], [row('a', 1, 'x'.repeat(300))])[0].preview.length, 200);

console.log('\n== diffKnown：记住见过的会话（筛选切换/懒加载不误报） ==');
{
  const rows = [row('a', 1, '你好'), row('b', 2, '在吗', '王先生')];
  const base = CW.diffKnown(null, rows, { silent: true });
  eq('静默基线：不产事件但记全会话', [base.events.length, Object.keys(base.known).sort()], [0, ['a', 'b']]);
  eq('首屏一次进来 >3 个没见过的会话 → bulk=true', CW.diffKnown({}, [row('x', 1, '1'), row('y', 1, '2'), row('z', 1, '3'), row('w', 1, '4')], {}).bulk, true);
  const bulk = CW.diffKnown({}, [row('x', 1, '1'), row('y', 1, '2'), row('z', 1, '3'), row('w', 1, '4')], {});
  eq('bulk 整批静默吸收不刷屏', [bulk.events.length, Object.keys(bulk.known).length], [0, 4]);
  const noChange = CW.diffKnown(base.known, rows, {});
  eq('已知会话没变化 → 无事件', noChange.events.length, 0);
  const aAgain = CW.diffKnown(base.known, [row('a', 1, '你好')], {});
  eq('切筛选后只剩部分会话：known 不丢，旧会话不误报', [aAgain.events.length, Object.keys(aAgain.known).sort()], [0, ['a', 'b']]);
  const backAll = CW.diffKnown(aAgain.known, rows, {});
  eq('切回全部：被隐藏过的 b 重新出现也不误报', backAll.events.length, 0);
  const newOne = CW.diffKnown(base.known, rows.concat([row('c', 1, '新招呼', '新 HR')]), {});
  eq('稳定期后单个新会话带未读 → new 事件', newOne.events.map((e) => [e.key, e.reason]), [['c', 'new']]);
  const up = CW.diffKnown(base.known, [row('a', 3, '你好'), row('b', 2, '在吗', '王先生')], {});
  eq('未读 1→3 → unread 事件', up.events.map((e) => [e.key, e.delta]), [['a', 2]]);
  const settling = CW.diffKnown(base.known, [row('a', 3, '新消息'), row('b', 2, '在吗', '王先生')], { silent: true });
  eq('silent 期间只吸收事件并更新 known', [settling.events.length, settling.known.a.unread], [0, 3]);
  const afterSettle = CW.diffKnown(settling.known, [row('a', 4, '又一条'), row('b', 2, '在吗', '王先生')], {});
  eq('silent 结束后新消息照常报（1→4 里注意 baseline 已被吸收成 3）', afterSettle.events.map((e) => [e.key, e.delta]), [['a', 1]]);
  const read = CW.diffKnown(base.known, [row('a', 0, '你好'), row('b', 2, '在吗', '王先生')], {});
  eq('已读清零：不产事件且 known 更新为 0', [read.events.length, read.known.a.unread], [0, 0]);
  const afterRead = CW.diffKnown(read.known, [row('a', 1, '新回复'), row('b', 2, '在吗', '王先生')], {});
  eq('已读后再来新消息 → 正常提醒', afterRead.events.map((e) => e.key), ['a']);
}

console.log('\n== acceptEvents ==');
{
  const t0 = 1000000;
  const ev = (key, name, preview) => ({ key: key, name: name, preview: preview });
  let r = CW.acceptEvents([ev('a', '刘女士', '你好')], {}, t0);
  eq('首条放行', r.accepted.length, 1);
  eq('记录去重表', r.recent.a.at, t0);
  let r2 = CW.acceptEvents([ev('a', '刘女士', '你好')], r.recent, t0 + 2000);
  eq('2 秒后同会话同预览 → 拦掉', r2.accepted.length, 0);
  let r3 = CW.acceptEvents([ev('a', '刘女士', '新的一条')], r.recent, t0 + 1000);
  eq('同一会话 1.5s 内预览变了也拦（重渲染连弹）', r3.accepted.length, 0);
  let r4 = CW.acceptEvents([ev('a', '刘女士', '新的一条')], r.recent, t0 + 3000);
  eq('1.5s 后同会话新预览 → 放行', r4.accepted.length, 1);
  let r5 = CW.acceptEvents([ev('open|刘女士', '刘女士', '你好')], r.recent, t0 + 1000);
  eq('不同 key 但同姓名同预览（跨来源）→ 拦掉', r5.accepted.length, 0);
  let r6 = CW.acceptEvents([ev('open|刘女士', '刘女士', '完全不同的消息')], r.recent, t0 + 1000);
  eq('不同 key 不同预览 → 放行并记录新 sig', r6.accepted.length, 1);
  let r7 = CW.acceptEvents([ev('b', '刘女士', '你好')], r6.recent, t0 + 13000);
  eq('超过 12 秒 TTL 后同预览可再提醒', r7.accepted.length, 1);
  let r8 = CW.acceptEvents([ev('c', '王先生', '在吗')], r.recent, t0 + CW.RECENT_TTL * 5 + 60000);
  eq('过期条目被清理（只剩本次 key + 姓名预览签名）', Object.keys(r8.recent).sort(), ['c', 'sig:王先生|在吗']);
  let r9 = CW.acceptEvents([null, {}, ev('d', 'x', 'y')], {}, t0);
  eq('脏事件被忽略', r9.accepted.length, 1);
}

console.log('\n== buildNotification ==');
{
  const n = CW.buildNotification({ key: 'a|测试科技', name: '刘女士', company: '测试科技', preview: '方便明天面试吗？', delta: 1 });
  eq('id 前缀', n.id.indexOf('bzp-chat-'), 0);
  eq('id 稳定', CW.buildNotification({ key: 'a|测试科技', name: '刘女士', preview: 'x' }).id, n.id);
  eq('标题含姓名与公司', n.title, 'BOSS 新消息 · 刘女士 · 测试科技');
  eq('正文是预览', n.message, '方便明天面试吗？');
  const multi = CW.buildNotification({ key: 'b', name: '王先生', company: '', preview: '在吗', delta: 2 });
  eq('多条新消息带条数前缀', multi.message, '（2 条）在吗');
  eq('无公司时不拼公司', multi.title, 'BOSS 新消息 · 王先生');
  const empty = CW.buildNotification({ key: 'c', name: '', company: '', preview: '', delta: 1 });
  eq('空预览兜底文案', empty.message, '发来一条新消息，点开查看');
  eq('空姓名兜底', empty.title, 'BOSS 新消息 · BOSS 联系人');
}

console.log('\n== 角标 / 工具 ==');
eq('sumUnread 累加', CW.sumUnread([{ unread: 2 }, { unread: 0 }, { unread: 5 }]), 7);
eq('sumUnread 容忍脏数据', CW.sumUnread([{ unread: -1 }, null, { unread: '3' }]), 3);
eq('badge 0 → 空', CW.badgeText(0), '');
eq('badge 5 → 5', CW.badgeText(5), '5');
eq('badge 100 → 99+', CW.badgeText(100), '99+');
eq('时间样式 12:30', CW.isTimeLike('12:30'), true);
eq('时间样式 昨天', CW.isTimeLike('昨天'), true);
eq('时间样式 04月13日', CW.isTimeLike('04月13日'), true);
eq('普通文字不是时间', CW.isTimeLike('你好'), false);

console.log('\n' + (fails === 0 ? 'ALL PASS' : 'FAILED') + ' · ' + count + ' 项 · 失败 ' + fails);
process.exit(fails === 0 ? 0 : 1);
