#!/usr/bin/env node
/**
 * dev/test-score-queue.js — 批量打分调度单测（纯 Node，不联网、不花钱）
 *
 * 测的是「这一轮该挑谁、挑错时怎么刹车」，不测模型判得准不准。
 * AI 调用全部用桩替换，能跑出 401/429/连续失败这些真实服务端才会发生的情况。
 *
 * 跑法：node dev/test-score-queue.js
 */

const path = require('path');

globalThis.ScoreRules = require(path.join(__dirname, '..', 'score-rules.js'));
globalThis.ScoreAI = require(path.join(__dirname, '..', 'score-ai.js'));
const Q = require(path.join(__dirname, '..', 'score-queue.js'));

let fails = 0;
const check = (cond, label) => {
  if (cond) console.log('  PASS ' + label);
  else { fails++; console.log('  FAIL ' + label); }
};

const PROFILE = {
  titles: ['Java 后端'],
  city: '深圳',
  districts: ['南山区'],
  salaryMin: 25,
  salaryMax: 40,
  years: 8,
  education: '本科',
  coreSkills: ['Java', 'Spring Boot', 'MySQL', 'Redis'],
  excludes: ['外包']
};

const job = (id, title, salary, extra) => Object.assign({
  id: String(id),
  title: title,
  company: '某公司',
  salary: salary || '30-45K',
  location: '深圳·南山区',
  experience: '5-10年',
  education: '本科',
  skills: ['Java', 'Spring Boot'],
  description: '负责后端系统设计与开发，熟悉 Java、Spring Boot、MySQL、Redis、微服务'
}, extra || {});

// 高分（方向、能力、层级、硬性都对得上）
const goodJobs = [1, 2, 3, 4, 5, 6, 7].map((n) => job(n, 'Java 后端开发工程师'));
// 低分（方向不对，规则分必然低于 60）
const badJobs = [101, 102, 103].map((n) => job(n, '前端开发工程师', '8-12K', {
  skills: ['Vue', 'React'],
  description: '负责 H5 页面与组件库开发，熟悉 Vue3、TypeScript、Webpack'
}));

const runningTask = (over) => Q.normalizeTask(Object.assign({
  status: 'running', scope: 'good', minRule: 60, total: 0, done: 0, failed: 0
}, over || {}));

(async () => {
  console.log('\n== 1. 状态门槛 ==');
  const idle = Q.planBatch({ jobs: goodJobs, scores: {}, profile: PROFILE, profileVersion: 1, task: Q.emptyTask() });
  check(idle.skip && !idle.run, 'idle 状态什么都不做');
  check(Q.planBatch({ jobs: goodJobs, scores: {}, profile: null, profileVersion: 1, task: runningTask() }).task.status === 'paused',
    '没画像直接暂停，不白跑');

  console.log('\n== 2. 挑谁：只跑规则分达标的 ==');
  const plan1 = Q.planBatch({
    jobs: goodJobs.concat(badJobs), scores: {}, profile: PROFILE, profileVersion: 1, task: runningTask()
  });
  check(plan1.run, '有活可干');
  check(plan1.batch.length === Q.BATCH, '单批上限 ' + Q.BATCH + ' 条（实际 ' + plan1.batch.length + '）');
  check(plan1.remaining === 7, '待办是 7 条高分岗，3 条低分岗被排除（实际 ' + plan1.remaining + '）');
  check(plan1.batch.every((it) => it.rule.score >= 60), '入选的规则分都 ≥ 60');
  check(plan1.scores['101'] && plan1.scores['101'].by !== 'ai', '低分岗仍写入规则分，只是不花 AI 的钱');
  check(plan1.scores['101'].by === 'rule', '低分岗标记来源 rule');

  const planAll = Q.planBatch({
    jobs: goodJobs.concat(badJobs), scores: {}, profile: PROFILE, profileVersion: 1,
    task: runningTask({ scope: 'all' })
  });
  check(planAll.remaining === 10, 'scope=all 时不筛分数，10 条全进队（实际 ' + planAll.remaining + '）');

  console.log('\n== 3. 不重复花钱 ==');
  const aiScored = {};
  aiScored['1'] = { score: 95, verdict: 'strong', by: 'ai', v: 1, dims: { direction: 25, ability: 40, level: 15, hard: 20 } };
  const plan2 = Q.planBatch({
    jobs: goodJobs, scores: aiScored, profile: PROFILE, profileVersion: 1, task: runningTask({ total: 7, done: 1 })
  });
  check(!plan2.batch.some((it) => String(it.job.id) === '1'), '已精判过的岗位不再进队');
  check(plan2.scores['1'].by === 'ai', '旧 AI 分被原样保留');
  check(plan2.remaining === 6, '剩余 6 条（实际 ' + plan2.remaining + '）');
  check(plan2.task.total === 7, 'total 保持 7，不因剩余变少而缩水');

  const staleAi = { '1': { score: 95, verdict: 'strong', by: 'ai', v: 0, dims: { direction: 25, ability: 40, level: 15, hard: 20 } } };
  const plan3 = Q.planBatch({ jobs: goodJobs, scores: staleAi, profile: PROFILE, profileVersion: 1, task: runningTask() });
  check(plan3.batch.some((it) => String(it.job.id) === '1'), '画像版本过期（v0）的 AI 分要重算');

  console.log('\n== 3b. 规则分不等于完成 ==');
  // 页面一打开就会把所有岗位算成规则分（免费）。如果把它当"已完成"，
  // 批量任务会一启动就判定 done——这是实现时真踩到的坑。
  const planRule = Q.planBatch({ jobs: goodJobs.concat(badJobs), scores: {}, profile: PROFILE, profileVersion: 1, task: runningTask() });
  check(planRule.task.done === 0, '刚算出规则分时 done 仍为 0');
  const planRule2 = Q.planBatch({ jobs: goodJobs.concat(badJobs), scores: planRule.scores, profile: PROFILE, profileVersion: 1, task: runningTask() });
  check(planRule2.remaining === 7, '只有规则分不会让任务「一启动就完成」（剩 ' + planRule2.remaining + ' 条）');
  check(planRule2.task.done === 0, 'done 只统计 AI 精判过的条数');
  check(planRule2.task.skipped === 3, '低分岗记为 skipped（' + planRule2.task.skipped + ' 条，不花钱）');

  console.log('\n== 4. 执行与刹车 ==');
  const okCall = async () => ({
    ok: true, latencyMs: 1200, model: 'deepseek-chat',
    ai: { skill: 36, level: 14, fits: ['技术栈对口'], risks: [], advice: '投', outsourcing: { is: false, evidence: '' } }
  });
  const planA = Q.planBatch({ jobs: goodJobs, scores: {}, profile: PROFILE, profileVersion: 1, task: runningTask() });
  const runA = await Q.executeBatch(planA, okCall);
  check(runA.task.done === 5, '成功 5 条（实际 ' + runA.task.done + '）');
  check(runA.task.status === 'running', '还有剩余，任务保持 running');
  const firstId = String(planA.batch[0].job.id);
  check(runA.scores[firstId].by === 'ai', '结果标记来源 ai');
  check(runA.scores[firstId].v === 1, 'AI 分带上当前画像版本');
  check(runA.scores[firstId].dims.ability === 36, '能力维度用 AI 判的 36');

  const authCall = async () => ({ ok: false, code: 'AUTH_401', message: 'API Key 无效或已过期' });
  const runB = await Q.executeBatch(planA, authCall);
  check(runB.task.status === 'paused' && runB.stop, '401 立即暂停整个任务');
  check(/Key/.test(runB.task.pauseReason), '暂停原因写清楚（' + runB.task.pauseReason + '）');
  check(runB.task.done === 0, '401 时一条都没算成功');

  const quotaCall = async () => ({ ok: false, code: 'QUOTA_402', message: '账户余额不足' });
  const runC = await Q.executeBatch(planA, quotaCall);
  check(runC.task.status === 'paused', '402 余额不足同样立即暂停');

  let rateCalls = 0;
  const rateCall = async () => { rateCalls++; return { ok: false, code: 'RATE_429', message: '触发限流' }; };
  const runD = await Q.executeBatch(planA, rateCall);
  check(rateCalls === 1, '429 立刻收工，不把整个批次打完（实际 ' + rateCalls + ' 次）');
  check(runD.task.status === 'running', '429 不暂停任务，等下个周期再来');
  check(runD.task.failed === 0, '429 不计入失败');

  let flakyCalls = 0;
  const flakyCall = async () => { flakyCalls++; return { ok: false, code: 'NET_FAIL', message: '网络请求失败' }; };
  const runE = await Q.executeBatch(planA, flakyCall);
  check(runE.task.status === 'paused', '连续失败 3 条后暂停');
  check(flakyCalls === 3, '只打了 3 次就停手，没继续烧（实际 ' + flakyCalls + ' 次）');
  check(/连续 3 条/.test(runE.task.pauseReason), '暂停原因说明是连续失败');

  console.log('\n== 5. 收尾 ==');
  const nearDone = {};
  goodJobs.slice(0, 6).forEach((j) => {
    nearDone[j.id] = { score: 90, verdict: 'strong', by: 'ai', v: 1, dims: { direction: 25, ability: 36, level: 14, hard: 20 } };
  });
  const planF = Q.planBatch({
    jobs: goodJobs, scores: nearDone, profile: PROFILE, profileVersion: 1, task: runningTask({ total: 7, done: 6 })
  });
  const runF = await Q.executeBatch(planF, okCall);
  const afterF = Q.planBatch({
    jobs: goodJobs, scores: runF.scores, profile: PROFILE, profileVersion: 1, task: runF.task
  });
  check(afterF.task.status === 'done', '全部处理完后状态变 done');
  check(!afterF.run, 'done 之后不再挑任务');
  check(afterF.task.consecutiveFailures === 0, '完成时把连续失败计数清零，避免下次一上来就暂停');

  console.log('\n== 5b. 勾选名单（只打勾的那几条）==');
  // 3 条高分 + 3 条低分，名单只勾 1 条高分 + 1 条低分：
  // 低分那条必须被打，因为「勾了」= 明确授权，不再走 60 分门槛
  const mixed = goodJobs.concat(badJobs);
  const pickedPlan = Q.planBatch({
    jobs: mixed, scores: {}, profile: PROFILE, profileVersion: 1,
    task: runningTask({ scope: 'picked', ids: ['2', '102'] })
  });
  const pickedIds = pickedPlan.batch.map((x) => String(x.job.id)).sort();
  check(pickedIds.join(',') === '102,2', '只挑名单里的 2 条，全库其余 8 条不碰（实际 ' + pickedIds.join(',') + '）');
  check(pickedPlan.task.total === 2, '总数按名单算成 2，不按全库（实际 ' + pickedPlan.task.total + '）');
  check(pickedPlan.task.skipped === 0, '勾选模式不再按规则分 60 分跳过');

  // 名单外的高分岗不能被顺手带上——这是本次 bug 的核心
  const onlyGood = Q.planBatch({
    jobs: mixed, scores: {}, profile: PROFILE, profileVersion: 1,
    task: runningTask({ scope: 'picked', ids: ['3'] })
  });
  check(onlyGood.batch.length === 1 && String(onlyGood.batch[0].job.id) === '3', '勾 1 条就只挑 1 条');

  // 名单里的岗位已被清空：要暂停并说清原因，而不是「已完成 0 条」
  const stalePlan = Q.planBatch({
    jobs: goodJobs, scores: {}, profile: PROFILE, profileVersion: 1,
    task: runningTask({ scope: 'picked', ids: ['9999'] })
  });
  check(!stalePlan.run && stalePlan.task.status === 'paused', '名单全失效时暂停，不静默跑成已完成');
  check(/不在本地列表/.test(stalePlan.task.pauseReason), '暂停原因写明「已不在本地列表」：' + stalePlan.task.pauseReason);

  // 已打过 AI 分的不重复花钱，但算进名单进度
  const oneScored = { 2: { score: 88, by: 'ai', v: 1, dims: {} } };
  const halfPlan = Q.planBatch({
    jobs: mixed, scores: oneScored, profile: PROFILE, profileVersion: 1,
    task: runningTask({ scope: 'picked', ids: ['2', '102'] })
  });
  check(halfPlan.task.done === 1 && halfPlan.batch.length === 1, '名单里已打分的只计数不重跑（done=1，剩 1 条）');

  // 脏名单：重复、数字 id、空值、非数组
  const dirty = Q.normalizeTask({ scope: 'picked', ids: [2, '2', '', null, ' 102 ', '102'] });
  check(dirty.ids.join(',') === '2,102', '名单去重+转字符串+去空白（实际 ' + JSON.stringify(dirty.ids) + '）');
  const noIds = Q.normalizeTask({ scope: 'picked', ids: [] });
  check(noIds.scope === 'good', '声明 picked 却没名单 → 退回 good，不把整库当勾选');
  const junkIds = Q.normalizeTask({ scope: 'picked', ids: 'not-an-array' });
  check(junkIds.scope === 'good' && junkIds.ids.length === 0, 'ids 不是数组时按无名单处理');
  const capIds = Q.normalizeTask({ scope: 'picked', ids: Array.from({ length: 6000 }, (_, i) => i) });
  check(capIds.ids.length === Q.MAX_IDS, '名单超长时截到 ' + Q.MAX_IDS + ' 条');
  check(Q.emptyTask().ids.length === 0, '重置出的空任务不带名单');

  console.log('\n== 6. 进度与成本预期 ==');  const p = Q.progressOf({ status: 'running', total: 100, done: 40, failed: 10 });
  check(p.pct === 50, '处理过半给 50%（实际 ' + p.pct + '）');
  check(Q.progressOf({}).pct === 0, 'total 为 0 时给 0，不出 NaN');
  check(Q.progressOf({ total: 10, done: 10 }).pct === 100, '封顶 100%');
  const c = Q.estimateCost(100);
  check(c.low < c.high && c.high > 0, '成本给区间 ' + c.low.toFixed(1) + '~' + c.high.toFixed(1) + ' 元（100 条）');
  check(Q.estimateCost(0).high === 0, '0 条时成本为 0');

  console.log('\n=== ' + (fails ? 'FAIL ' + fails : '全部通过') + ' ===');
  process.exit(fails ? 1 : 0);
})();
