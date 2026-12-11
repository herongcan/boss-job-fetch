#!/usr/bin/env node
/**
 * dev/test-apply-queue.js — 批量沟通队列逻辑单测
 *
 * 这块是唯一能纯单测覆盖的部分，也是错得最隐蔽的部分：
 * 去重漏一条就是重复骚扰 HR，配额算错就是撞平台上限。
 *
 * 跑法：node dev/test-apply-queue.js
 */

const AQ = require('../apply-queue.js');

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

function job(n, extra) {
  return Object.assign({
    id: 'j' + n,
    title: '岗位' + n,
    company: '公司' + n,
    url: 'https://www.zhipin.com/job_detail/j' + n + '.html'
  }, extra || {});
}

console.log('\n== 1. buildQueue 基本过滤 ==');
{
  const jobs = [
    job(1),
    job(2, { url: '' }),                        // 缺 URL
    job(3, { detailError: 'closed' }),          // 已关闭
    job(4),                                     // 已打过招呼
    job(5, { company: '公司1' }),                // 同公司（批内）
    job(6, { company: '腾讯' })                  // 今天投过
  ];
  const r = AQ.buildQueue(jobs, {
    greeted: { j4: { at: 1 } },
    logDay: { count: 3, byCompany: { 腾讯: 1 } }
  });
  eq('待办', r.queue, ['j1', 'j6'].filter((x) => x !== 'j6'));
  eq('跳过原因', r.skipped.map((s) => s.id + ':' + s.reason), [
    'j2:no-url', 'j3:closed', 'j4:already', 'j5:dup-company', 'j6:dup-company'
  ]);
}

console.log('\n== 2. 允许同公司投多次时不去重 ==');
{
  const r = AQ.buildQueue([job(1), job(2, { company: '公司1' })], { allowSameCompany: true });
  eq('待办', r.queue, ['j1', 'j2']);
  eq('跳过', r.skipped, []);
}

console.log('\n== 3. 只处理选中的几条 ==');
{
  const r = AQ.buildQueue([job(1), job(2), job(3)], { ids: ['j1', 'j3'] });
  eq('待办', r.queue, ['j1', 'j3']);
}

console.log('\n== 4. 公司为空不参与去重 ==');
{
  const r = AQ.buildQueue([job(1, { company: '' }), job(2, { company: '' })], {});
  eq('待办', r.queue, ['j1', 'j2']);
}

console.log('\n== 5. 配额 ==');
{
  const log = { [AQ.todayKey()]: { count: 14, byCompany: {} } };
  const q = AQ.quotaOf(log, { dailyLimit: 15 });
  eq('已用', q.used, 14);
  eq('剩余', q.left, 1);
  eq('是否耗尽', q.exhausted, false);

  const full = AQ.quotaOf({ [AQ.todayKey()]: { count: 15, byCompany: {} } }, { dailyLimit: 15 });
  eq('用完时 exhausted', full.exhausted, true);
  eq('用完时剩余', full.left, 0);

  const empty = AQ.quotaOf({}, {});
  eq('默认上限', empty.limit, AQ.DAILY_LIMIT);
  eq('无记录时已用', empty.used, 0);
}

console.log('\n== 6. recordGreet 累加与 7 天清理 ==');
{
  let log = {};
  log = AQ.recordGreet(log, '腾讯');
  log = AQ.recordGreet(log, '腾讯');
  log = AQ.recordGreet(log, '字节');
  const today = log[AQ.todayKey()];
  eq('今日总数', today.count, 3);
  eq('腾讯次数', today.byCompany['腾讯'], 2);
  eq('字节次数', today.byCompany['字节'], 1);

  // 造 9 天历史，验证只留最近 7 天
  const old = { '2026-01-01': { count: 1 }, '2026-01-02': { count: 1 }, '2026-01-03': { count: 1 },
    '2026-01-04': { count: 1 }, '2026-01-05': { count: 1 }, '2026-01-06': { count: 1 },
    '2026-01-07': { count: 1 }, '2026-01-08': { count: 1 }, '2026-01-09': { count: 1 } };
  const trimmed = AQ.recordGreet(old, 'x');
  if (Object.keys(trimmed).length <= 7) ok('日志天数收敛到 ' + Object.keys(trimmed).length + ' 天');
  else bad('日志没有收敛', String(Object.keys(trimmed).length));
}

console.log('\n== 7. commit 推进游标 ==');
{
  let t = AQ.normalizeTask({ queue: ['a', 'b', 'c'], cursor: 0 });
  t = AQ.commit(t, 'a', 'greeted');
  eq('游标', t.cursor, 1);
  eq('计数 greeted', t.counters.greeted, 1);
  eq('结果状态', t.result.a.status, 'greeted');

  t = AQ.commit(t, 'b', 'skipped', 'manual');
  eq('游标再推进', t.cursor, 2);
  eq('计数 skipped', t.counters.skipped, 1);
  eq('跳过原因', t.result.b.reason, 'manual');
}

console.log('\n== 8. 乱序回执不越过前面的条目 ==');
{
  let t = AQ.normalizeTask({ queue: ['a', 'b', 'c'], cursor: 0 });
  t = AQ.commit(t, 'c', 'greeted');   // 用户先点了第三条的回执
  eq('游标不动', t.cursor, 0);
  eq('但结果已记', t.result.c.status, 'greeted');

  t = AQ.commit(t, 'a', 'greeted');
  eq('a 完成后跳过已有结果的 c', t.cursor, 1);
}

console.log('\n== 9. nextPending 跳过已有结果 ==');
{
  const t = AQ.normalizeTask({ queue: ['a', 'b', 'c'], cursor: 0, result: { a: { status: 'greeted' } } });
  eq('下一条', AQ.nextPending(t).id, 'b');
  const done = AQ.normalizeTask({ queue: ['a'], cursor: 1 });
  eq('没有下一条', AQ.nextPending(done), null);
}

console.log('\n== 10. 连续失败熔断 ==');
{
  let t = AQ.normalizeTask({ queue: ['a', 'b', 'c', 'd'] });
  t = AQ.commit(t, 'a', 'failed', 'no-button');
  eq('1 次失败不熔断', AQ.consecutiveFailed(t), false);
  t = AQ.commit(t, 'b', 'failed', 'no-button');
  eq('2 次失败不熔断', AQ.consecutiveFailed(t), false);
  t = AQ.commit(t, 'c', 'failed', 'no-button');
  eq('3 次失败熔断', AQ.consecutiveFailed(t), true);

  let t2 = AQ.normalizeTask({ queue: ['a', 'b', 'c', 'd'] });
  t2 = AQ.commit(t2, 'a', 'failed');
  t2 = AQ.commit(t2, 'b', 'greeted');
  t2 = AQ.commit(t2, 'c', 'failed');
  eq('中间有成功就清零', AQ.consecutiveFailed(t2), false);
}

console.log('\n== 11. 汇总 ==');
{
  let t = AQ.normalizeTask({ queue: ['a', 'b', 'c', 'd'] });
  t = AQ.commit(t, 'a', 'greeted');
  t = AQ.commit(t, 'b', 'skipped', 'manual');
  t = AQ.commit(t, 'c', 'failed', 'no-button');
  const s = AQ.summarize(t);
  eq('总数', s.total, 4);
  eq('已完成', s.done, 3);
  eq('剩余', s.remaining, 1);
  eq('百分比', s.percent, 75);
  eq('greeted/skipped/failed', [s.greeted, s.skipped, s.failed], [1, 1, 1]);
}

console.log('\n== 12. 完成判定与坏数据兜底 ==');
{
  eq('游标到底即完成', AQ.isFinished(AQ.normalizeTask({ queue: ['a'], cursor: 1 })), true);
  eq('没到底未完成', AQ.isFinished(AQ.normalizeTask({ queue: ['a', 'b'], cursor: 1 })), false);

  const weird = AQ.normalizeTask({ status: 'boom', cursor: 99, queue: ['a'], counters: { greeted: 'x' } });
  eq('未知状态归零', weird.status, 'idle');
  eq('游标不越界', weird.cursor, 1);
  eq('脏计数修正', weird.counters.greeted, 0);
}

console.log('\n' + (fails === 0 ? `全部通过（${count} 项）` : `${fails} 项失败`));
process.exit(fails === 0 ? 0 : 1);
