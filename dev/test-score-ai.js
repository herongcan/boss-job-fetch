#!/usr/bin/env node
/**
 * dev/test-score-ai.js — AI 打分模块单测（纯 Node，不联网、不花钱）
 *
 * 全部用注入的 fetch 桩跑，验证的是「请求怎么发、错误怎么分层、结果怎么钳制」，
 * 不验证模型判得准不准——那是提示词的事，只能在真机上抽样看。
 *
 * 跑法：node dev/test-score-ai.js
 */

const path = require('path');

globalThis.Provider = require(path.join(__dirname, '..', 'provider.js'));
globalThis.ScoreRules = require(path.join(__dirname, '..', 'score-rules.js'));
const AI = require(path.join(__dirname, '..', 'score-ai.js'));

let fails = 0;
const ok = (m) => console.log('  PASS ' + m);
const bad = (m, extra) => { fails++; console.log('  FAIL ' + m + (extra ? ' → ' + extra : '')); };
const eq = (actual, expected, label) => {
  if (String(actual) === String(expected)) ok(label + ' = ' + actual);
  else bad(label, '期望 ' + expected + '，实际 ' + actual);
};

const provider = {
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: 'sk-test',
  model: 'deepseek-chat'
};
const profile = {
  titles: ['Java 后端'],
  city: '深圳',
  districts: ['南山区'],
  salaryMin: 25,
  salaryMax: 40,
  years: 8,
  education: '本科',
  coreSkills: ['Java', 'Spring Boot'],
  excludes: ['外包']
};
const job = {
  id: 'j1',
  title: 'Java 后端开发',
  company: '某公司',
  salary: '30-45K',
  location: '深圳·南山区',
  experience: '5-10年',
  education: '本科',
  skills: ['Java', 'Spring Boot'],
  description: '负责交易系统后端开发，要求熟悉 Spring Boot 与 MySQL。'
};

// 构造一个 OpenAI 格式的成功响应
const chatOk = (payload) => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({
    model: 'deepseek-chat',
    usage: { prompt_tokens: 100, completion_tokens: 50 },
    choices: [{ message: { content: typeof payload === 'string' ? payload : JSON.stringify(payload) } }]
  })
});

const httpFail = (status, body) => ({ ok: false, status, text: async () => body || '' });

(async () => {
  console.log('\n== 提示词拼装 ==');
  const messages = AI.buildMessages(profile, job);
  eq(messages.length, 2, '消息条数');
  eq(messages[0].role, 'system', '第一条是 system');
  const userContent = messages[1].content;
  const idxProfile = userContent.indexOf('【候选人】');
  const idxJob = userContent.indexOf('【岗位】');
  if (idxProfile === 0 && idxJob > idxProfile) ok('画像在前、JD 在后（前缀缓存才命中）');
  else bad('消息顺序不对', `画像@${idxProfile} JD@${idxJob}`);
  if (userContent.indexOf('Java 后端') >= 0 && userContent.indexOf('30-45K') >= 0) ok('画像与 JD 内容都在');
  else bad('消息内容缺失');

  // 超长 JD 必须截断，否则单条成本不可控
  const longJob = Object.assign({}, job, { description: 'x'.repeat(9000) });
  const longMsg = AI.buildMessages(profile, longJob)[1].content;
  if (longMsg.length < 6000) ok('超长 JD 已截断（' + longMsg.length + ' 字符）');
  else bad('超长 JD 未截断', longMsg.length);

  console.log('\n== 端点与状态码 ==');
  eq(globalThis.Provider.endpointOf('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/chat/completions', '端点拼接');
  eq(globalThis.Provider.endpointOf('https://x.com/v1/chat/completions'), 'https://x.com/v1/chat/completions', '已含端点不重复拼');
  eq(AI.codeOfStatus(401), 'AUTH_401', '401');
  eq(AI.codeOfStatus(402), 'QUOTA_402', '402');
  eq(AI.codeOfStatus(429), 'RATE_429', '429');
  eq(AI.codeOfStatus(503), 'MODEL_5XX', '503');
  if (!AI.retryable('AUTH_401') && !AI.retryable('QUOTA_402')) ok('401/402 不重试');
  else bad('401/402 被标成了可重试');
  if (AI.retryable('RATE_429') && AI.retryable('NET_TIMEOUT')) ok('429/超时可重试');
  else bad('可重试标记缺失');

  console.log('\n== 错误分层（文案必须互不相同）==');
  const cases = [
    [httpFail(401, '{"error":"invalid api key"}'), 'AUTH_401'],
    [httpFail(402, '{"error":"insufficient balance"}'), 'QUOTA_402'],
    [httpFail(429, 'rate limited'), 'RATE_429'],
    [httpFail(500, 'boom'), 'MODEL_5XX'],
    [{ ok: true, status: 200, text: async () => '这不是JSON' }, 'BAD_JSON'],
    [{ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '抱歉我不能' } }] }) }, 'BAD_JSON']
  ];
  const seen = new Set();
  for (const [response, expected] of cases) {
    const r = await AI.sendOnce(provider, messages, { fetchImpl: async () => response });
    if (r.code === expected) ok('HTTP 场景 → ' + expected);
    else bad('错误码不对', '期望 ' + expected + '，实际 ' + r.code);
    if (r.message) seen.add(r.message);
  }
  // 超时
  const timeout = await AI.sendOnce(provider, messages, {
    fetchImpl: async () => { const e = new Error('The operation was aborted'); e.name = 'AbortError'; throw e; }
  });
  eq(timeout.code, 'NET_TIMEOUT', '超时');
  // 网络错误
  const netErr = await AI.sendOnce(provider, messages, {
    fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); }
  });
  eq(netErr.code, 'NET_FAIL', '网络失败');
  if (seen.size >= 4) ok('四种高频错误的文案互不相同（' + seen.size + ' 种）');
  else bad('错误文案重复了', seen.size + ' 种');

  console.log('\n== response_format 不兼容时的降级 ==');
  // 这一步必须走 scoreJob：sendOnce 只负责把「值得关掉 json 模式重试」标出来，
  // 真正重发的是 scoreJob
  let calls = 0;
  const bodies = [];
  const fallback = await AI.scoreJob(provider, profile, job, {
    fetchImpl: async (url, init) => {
      calls++;
      const body = JSON.parse(init.body);
      bodies.push(body);
      // 第一版服务商不认 response_format，只要带它就 400
      if (body.response_format) return httpFail(400, 'response_format is not supported');
      return chatOk({ skill: 30, level: 10, fits: [], risks: [], advice: '投', outsourcing: { is: false, evidence: '' } });
    }
  });
  if (fallback.ok && calls === 2 && !bodies[1].response_format) ok('400 时关掉 response_format 重试成功');
  else bad('降级未生效', 'calls=' + calls + ' ok=' + fallback.ok);

  console.log('\n== 输出钳制 ==');
  const wild = AI.normalizeAi({
    skill: 88,
    level: 99,
    fits: ['a', 'b', 'c', 'd', 'e'],
    risks: ['r1', 'r2', 'r3'],
    advice: '一'.repeat(80),
    outsourcing: { is: true, evidence: '' }
  });
  eq(wild.skill, 40, 'skill 越界钳到 40');
  eq(wild.level, 15, 'level 越界钳到 15');
  eq(wild.fits.length, 3, 'fits 最多 3 条');
  eq(wild.risks.length, 2, 'risks 最多 2 条');
  if (wild.advice.length <= 40) ok('advice 截断到 40 字');
  else bad('advice 未截断', wild.advice.length);
  if (wild.outsourcing.is === false) ok('无 evidence 时外包判定强制为 false');
  else bad('无证据却判了外包');
  const noScore = AI.normalizeAi({ fits: ['a'] });
  if (noScore.degraded) ok('缺分数标记 degraded');
  else bad('未标记 degraded');
  eq(AI.normalizeAi({ skill: '34' }).skill, 34, '字符串数字可解析');

  console.log('\n== 解析带围栏的回复 ==');
  const fenced = AI.parseModelOutput('好的，结果如下：\n```json\n{"skill":20,"level":8}\n```\n希望有帮助');
  eq(fenced && fenced.skill, 20, '能从围栏与废话里抠出 JSON');
  eq(AI.parseModelOutput('nothing here'), null, '无 JSON 返回 null');

  console.log('\n== 与规则分合并 ==');
  const ruleRec = {
    dims: { direction: 22, ability: 30, level: 12, hard: 18 },
    blockers: [],
    reasons: { direction: '命中方向', hard: '城市匹配' },
    missing: false
  };
  const aiGood = AI.normalizeAi({ skill: 34, level: 13, fits: ['技术栈对口'], risks: ['要求统招'], advice: '可投', outsourcing: { is: false } });
  const merged = AI.combine(ruleRec, aiGood, { profileVersion: 3, latencyMs: 1800, model: 'deepseek-chat' });
  eq(merged.score, 22 + 34 + 13 + 18, '总分 = 方向 + AI能力 + AI层级 + 硬性');
  eq(merged.verdict, 'strong', '87 分判为强匹配');
  eq(merged.dims.direction, 22, '方向沿用规则分');
  eq(merged.by, 'ai', '标记来源 ai');
  eq(merged.v, 3, '带 profileVersion');

  const blocked = AI.combine(Object.assign({}, ruleRec, { blockers: ['城市不符：北京'] }), aiGood, {});
  eq(blocked.score, 39, '城市不符封顶 39');
  const excluded = AI.combine(
    Object.assign({}, ruleRec, { blockers: ['命中排除词「外包」'] }), aiGood, {}
  );
  eq(excluded.score, 20, '命中排除词封顶 20');

  const outsourceAi = AI.normalizeAi({ skill: 34, level: 13, fits: [], risks: [], advice: '', outsourcing: { is: true, evidence: '本岗位为人力外包派驻' } });
  const downgraded = AI.combine(ruleRec, outsourceAi, {});
  eq(downgraded.verdict, 'partial', '疑似外包把 strong 降为 partial');
  if (downgraded.risks[0] && downgraded.risks[0].indexOf('疑似外包') === 0) ok('风险清单首行写明疑似外包');
  else bad('风险清单没写疑似外包');

  console.log('\n== 重试策略 ==');
  let attempts = 0;
  const retried = await AI.scoreJob(provider, profile, job, {
    fetchImpl: async () => {
      attempts++;
      if (attempts === 1) return httpFail(503, 'overloaded');
      return chatOk({ skill: 28, level: 11, fits: [], risks: [], advice: '', outsourcing: { is: false } });
    }
  });
  if (retried.ok && attempts === 2) ok('5xx 重试一次后成功');
  else bad('重试未生效', 'attempts=' + attempts);

  let authAttempts = 0;
  const authFail = await AI.scoreJob(provider, profile, job, {
    fetchImpl: async () => { authAttempts++; return httpFail(401, 'bad key'); }
  });
  if (!authFail.ok && authFail.code === 'AUTH_401' && authAttempts === 1) ok('401 不重试（避免反复无效请求）');
  else bad('401 被重试了', 'attempts=' + authAttempts);

  console.log('\n== 请求体 ==');
  let sentBody = null;
  let sentHeaders = null;
  await AI.sendOnce(provider, messages, {
    fetchImpl: async (url, init) => { sentBody = JSON.parse(init.body); sentHeaders = init.headers; return chatOk({ skill: 1, level: 1 }); }
  });
  eq(sentBody.temperature, 0.2, 'temperature');
  eq(sentBody.max_tokens, 500, 'max_tokens');
  eq(sentBody.model, 'deepseek-chat', 'model');
  if (/^Bearer sk-/.test(sentHeaders.Authorization)) ok('Authorization 走 Bearer');
  else bad('Authorization 头不对', sentHeaders.Authorization);

  console.log('\n=== ' + (fails ? 'FAIL ' + fails : '全部通过') + ' ===');
  process.exit(fails ? 1 : 0);
})();
