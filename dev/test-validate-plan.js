#!/usr/bin/env node
/**
 * dev/test-validate-plan.js — 「校验下架」任务规划单测
 *
 * 覆盖：哪些记录要查（跳过已标下架 / 7 天内确认在招）、排序（从没查过的优先、旧的优先）、
 * 默认一次下发全部待查、自定义上限仍生效、remaining 计数与按钮上的待查数一致。
 *
 * 跑法：node dev/test-validate-plan.js
 */

const VP = require('../validate-plan.js');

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

const NOW = Date.UTC(2026, 11, 21, 0, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function job(n, extra) {
  return Object.assign({
    id: 'j' + n,
    title: '岗位' + n,
    crawlTime: new Date(NOW - n * DAY).toISOString()
  }, extra || {});
}

console.log('\n== 1. needsCheck：跳过已下架、有效期内已确认在招 ==');
{
  eq('从没查过 → 要查', VP.needsCheck(job(1), NOW), true);
  eq('刚确认在招 → 跳过', VP.needsCheck(job(1, { aliveAt: NOW - 1 * DAY }), NOW), false);
  eq('7 天前确认在招 → 要查', VP.needsCheck(job(1, { aliveAt: NOW - 7 * DAY }), NOW), true);
  eq('6 天 23 小时前确认在招 → 跳过', VP.needsCheck(job(1, { aliveAt: NOW - 7 * DAY + 1 }), NOW), false);
  eq('已标下架 → 不再查', VP.needsCheck(job(1, { closedAt: NOW - 1 * DAY }), NOW), false);
  eq('已下架同时有旧 aliveAt → 不再查', VP.needsCheck(job(1, { aliveAt: NOW - 30 * DAY, closedAt: NOW - 1 * DAY }), NOW), false);
  eq('没有 id → 不查', VP.needsCheck({ title: 'x' }, NOW), false);
  eq('null → 不查', VP.needsCheck(null, NOW), false);
}

console.log('\n== 2. 排序：从没查过的优先，同档旧的优先 ==');
{
  const jobs = [
    job(1, { aliveAt: NOW - 8 * DAY }), // 查过、已过期
    job(5),                              // 没查过，最旧（crawlTime 5 天前）
    job(2),                              // 没查过，2 天前
    job(3, { aliveAt: NOW - 20 * DAY }), // 查过，更旧
    job(4, { aliveAt: NOW - 9 * DAY })   // 查过
  ];
  const plan = VP.buildTasks(jobs, 10, NOW);
  eq('顺序', plan.tasks.map((t) => t.id), ['j5', 'j2', 'j3', 'j4', 'j1']);
  eq('remaining', plan.remaining, 5);
  eq('任务只带 id/title', Object.keys(plan.tasks[0]).sort(), ['id', 'title']);
}

console.log('\n== 3. 待查计数与规划一致 ==');
{
  const jobs = [
    job(1),
    job(2, { aliveAt: NOW - 1 * DAY }),
    job(3, { closedAt: NOW }),
    job(4, { aliveAt: NOW - 8 * DAY })
  ];
  eq('pendingCount', VP.pendingCount(jobs, NOW), 2);
  eq('buildTasks.remaining', VP.buildTasks(jobs, 50, NOW).remaining, 2);
  eq('pendingCount 非数组', VP.pendingCount(null, NOW), 0);
}

console.log('\n== 4. 默认一次下发全部待查 ==');
{
  const jobs = [];
  for (let i = 0; i < 120; i++) jobs.push(job(i));
  const plan = VP.buildTasks(jobs, undefined, NOW);
  eq('默认下发全部 120 条', plan.tasks.length, 120);
  eq('remaining 120 条', plan.remaining, 120);
  const small = VP.buildTasks(jobs, 7, NOW);
  eq('自定义上限 7 条仍生效', small.tasks.length, 7);
  eq('remaining 仍是总数', small.remaining, 120);
  eq('BATCH 常量 = Infinity', VP.BATCH, Infinity);
  eq('FRESH_MS 常量 = 7 天', VP.FRESH_MS, 7 * 24 * 60 * 60 * 1000);
}

console.log('\n== 5. 全都不需要查时任务为空 ==');
{
  const jobs = [job(1, { aliveAt: NOW - 1 * DAY }), job(2, { closedAt: NOW - 1 * DAY })];
  const plan = VP.buildTasks(jobs, 50, NOW);
  eq('tasks', plan.tasks, []);
  eq('remaining', plan.remaining, 0);
}

console.log('\n' + (fails === 0 ? `全部通过（${count} 项）` : `失败 ${fails}/${count} 项`));
process.exit(fails === 0 ? 0 : 1);
