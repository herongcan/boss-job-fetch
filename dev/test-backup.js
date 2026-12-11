#!/usr/bin/env node
/**
 * dev/test-backup.js — 备份/恢复单测（纯 Node，不碰 chrome、不写盘）
 *
 * 重点测两件事：
 *   1. 坏文件别把页面搞崩，报错要说人话；
 *   2. 恢复的合并语义要可预测——哪些被覆盖、哪些被保留、分数什么时候不带。
 *
 * 跑法：node dev/test-backup.js
 */

const path = require('path');
const B = require(path.join(__dirname, '..', 'backup.js'));

let fails = 0;
const check = (cond, label) => {
  if (cond) console.log('  PASS ' + label);
  else {
    fails++;
    console.log('  FAIL ' + label);
  }
};

const PROFILE = {
  titles: ['Java 后端'],
  city: '深圳',
  coreSkills: ['Java', 'Spring Boot'],
  salaryMin: 25,
  salaryMax: 40
};

const job = (id, extra) =>
  Object.assign(
    {
      id: String(id),
      title: 'Java 后端 ' + id,
      company: '某公司',
      salary: '30-45K',
      salaryStatus: 'ok',
      location: '深圳·南山区',
      crawlTime: '2026-12-01 10:00'
    },
    extra
  );

const ruleScore = (score) => ({ v: 5, score: score, verdict: 'partial', by: 'rule' });
const aiScore = (score) => ({ v: 5, score: score, verdict: 'strong', by: 'ai' });

console.log('\n[1] buildBackup 结构与原样性');
{
  const jobs = [job(1), job(2, { description: 'JD 正文' })];
  const scores = { 1: ruleScore(70), 2: aiScore(85) };
  const backup = B.buildBackup({ jobs, scores, profile: PROFILE, profileVersion: 5, extension: '1.21' });

  check(backup.schema === B.SCHEMA, '带 schema 标记');
  check(backup.schemaVersion === B.SCHEMA_VERSION, 'schemaVersion = 1');
  check(backup.counts.jobs === 2, 'counts.jobs = 2');
  check(backup.counts.withDetail === 1, 'counts.withDetail = 1');
  check(backup.counts.aiScores === 1, 'counts.aiScores = 1');
  check(backup.profileVersion === 5, 'profileVersion 保留');
  check(backup.jobs[0] === jobs[0], '岗位对象原样引用，不重写字段');
  check(backup.scores[2].by === 'ai', '分数原样保留');
  check(backup.provider === undefined, '不含 provider（API Key 不落盘）');
  check(!!backup.exportedAt && !Number.isNaN(Date.parse(backup.exportedAt)), 'exportedAt 是合法时间');
}

console.log('\n[2] parseBackup 坏输入');
{
  check(B.parseBackup('').ok === false, '空文件被拒');
  check(B.parseBackup('   ').ok === false, '纯空白被拒');
  check(B.parseBackup('{oops').ok === false, '非 JSON 被拒');
  check(/JSON/.test(B.parseBackup('{oops').error), '报错提到 JSON');
  check(B.parseBackup('123').ok === false, '标量被拒');
  check(B.parseBackup('{"schema":"other"}').ok === false, '别的 JSON 被拒');
  check(B.parseBackup('{"jobs":[]}').ok === false, '空岗位数组被拒');

  const noId = B.parseBackup(JSON.stringify({ jobs: [{ title: 'a' }, job(9)] }));
  check(noId.ok === true && noId.summary.droppedJobs === 1, '缺 id 的条目被丢弃并计数');
  check(noId.summary.jobs === 1, '只剩 1 条有效岗位');
}

console.log('\n[3] parseBackup 兼容「下载 JSON」的裸数组');
{
  const raw = JSON.stringify([job(1), job(2)]);
  const res = B.parseBackup(raw);
  check(res.ok === true, '裸数组能解析');
  check(res.kind === 'jobs-only', '标记为 jobs-only');
  check(res.summary.scores === 0, '没有分数');
  check(res.summary.jobs === 2, '2 条岗位');
  check(res.summary.bytes > 0, '估算了字节数');
}

console.log('\n[4] parseBackup 正常备份');
{
  const backup = B.buildBackup({
    jobs: [job(1), job(2, { description: 'JD' })],
    scores: { 1: aiScore(88), 2: ruleScore(55) },
    profile: PROFILE,
    profileVersion: 5
  });
  const res = B.parseBackup(JSON.stringify(backup));
  check(res.ok === true && res.kind === 'backup', '识别为自家备份');
  check(res.summary.jobs === 2, '岗位数 2');
  check(res.summary.withDetail === 1, '含详情 1');
  check(res.summary.aiScores === 1, 'AI 精判 1 条');
  check(res.summary.profileVersion === 5, '画像版本 5');
  check(res.summary.profile.titles[0] === 'Java 后端', '画像内容带回');
}

console.log('\n[5] planRestore 合并：新增 / 保留 / 更新');
{
  const current = {
    jobs: [job(1), job(2, { description: '本地补全的 JD' })],
    scores: { 1: ruleScore(60) },
    profile: PROFILE,
    profileVersion: 5
  };
  const backup = B.buildBackup({
    jobs: [job(2), job(3), job(4)],
    scores: {},
    profile: PROFILE,
    profileVersion: 5
  });
  const plan = B.planRestore(backup, current, 'merge');

  check(plan.ok === true, '规划成功');
  check(plan.stats.jobs === 4, '合并后 4 条');
  check(plan.stats.added === 2, '新增 2 条（3、4）');
  check(plan.stats.kept === 1, '保留 1 条（2 本地有详情）');
  check(plan.stats.updated === 0, '更新 0 条');
  const kept = plan.jobs.find((item) => item.id === '2');
  check(!!kept.description, 'id=2 保住了本地详情');
  check(plan.jobs[0].id === '1' && plan.jobs[3].id === '4', '本地在前、新增在后');
  check(plan.warnings.length === 1, '保留本地版本时给出提示');
}

console.log('\n[6] planRestore 合并：本地无详情时用备份的');
{
  const current = { jobs: [job(1)], scores: {}, profile: PROFILE, profileVersion: 5 };
  const backup = B.buildBackup({
    jobs: [job(1, { description: '备份里有 JD' })],
    scores: {},
    profile: PROFILE,
    profileVersion: 5
  });
  const plan = B.planRestore(backup, current, 'merge');
  check(plan.stats.updated === 1, '被备份覆盖 1 条');
  check(!!plan.jobs[0].description, '拿到了备份里的 JD');
}

console.log('\n[7] 画像版本不一致时不导入分数');
{
  const current = { jobs: [job(1)], scores: { 1: ruleScore(50) }, profile: PROFILE, profileVersion: 7 };
  const backup = B.buildBackup({
    jobs: [job(1)],
    scores: { 1: aiScore(90) },
    profile: PROFILE,
    profileVersion: 5
  });
  const plan = B.planRestore(backup, current, 'merge');

  check(plan.stats.scores === 0, '一条分数都没导入');
  check(plan.stats.skippedScores === 1, '跳过 1 条并计数');
  check(plan.scores['1'].by === 'rule', '现有规则分保留');
  check(/v5/.test(plan.warnings.join()) && /v7/.test(plan.warnings.join()), '提示里写清两个版本号');
}

console.log('\n[8] 当前没画像时，合并也采用备份的画像与分数');
{
  const current = { jobs: [], scores: {}, profile: null, profileVersion: 0 };
  const backup = B.buildBackup({
    jobs: [job(1)],
    scores: { 1: aiScore(92) },
    profile: PROFILE,
    profileVersion: 5
  });
  const plan = B.planRestore(backup, current, 'merge');

  check(plan.profileSource === 'backup', '画像来自备份');
  check(plan.profileVersion === 5, '版本跟着回来');
  check(plan.stats.scores === 1 && plan.stats.ai === 1, 'AI 分一并恢复');
  check(plan.warnings.length === 0, '没有警告');
}

console.log('\n[9] 覆盖模式：整表替换');
{
  const current = {
    jobs: [job(1), job(2)],
    scores: { 1: ruleScore(40), 2: ruleScore(70) },
    profile: PROFILE,
    profileVersion: 7
  };
  const backup = B.buildBackup({
    jobs: [job(3)],
    scores: { 3: aiScore(81) },
    profile: PROFILE,
    profileVersion: 5
  });
  const plan = B.planRestore(backup, current, 'replace');

  check(plan.mode === 'replace', '模式为 replace');
  check(plan.jobs.length === 1 && plan.jobs[0].id === '3', '只剩备份里的岗位');
  check(plan.stats.removed === 2, '记录被移除 2 条');
  check(plan.profileVersion === 5, '画像版本回到备份时的 5');
  check(plan.stats.ai === 1, 'AI 分恢复');
  check(Object.keys(plan.scores).length === 1, '旧分数被清掉');
}

console.log('\n[10] 孤儿分数被过滤');
{
  const current = { jobs: [], scores: {}, profile: PROFILE, profileVersion: 5 };
  const backup = B.buildBackup({
    jobs: [job(1)],
    scores: { 1: ruleScore(66), 999: ruleScore(90) },
    profile: PROFILE,
    profileVersion: 5
  });
  const plan = B.planRestore(backup, current, 'merge');
  check(plan.stats.scores === 1, '只导入有对应岗位的那条');
  check(plan.stats.orphanScores === 1, '孤儿分数计数 1');
  check(/找不到对应岗位/.test(plan.warnings.join()), '给出孤儿提示');
}

console.log('\n[11] 幂等：同一个备份连做两次合并');
{
  const current = { jobs: [job(1)], scores: {}, profile: PROFILE, profileVersion: 5 };
  const backup = B.buildBackup({ jobs: [job(1), job(2)], scores: {}, profile: PROFILE, profileVersion: 5 });
  const first = B.planRestore(backup, current, 'merge');
  const second = B.planRestore(backup, {
    jobs: first.jobs,
    scores: first.scores,
    profile: first.profile,
    profileVersion: first.profileVersion
  }, 'merge');

  check(second.stats.jobs === 2, '还是 2 条，没有翻倍');
  check(second.stats.added === 0, '第二次新增 0 条');
  check(second.stats.updated === 2, '同 ID 命中，按备份覆盖');
}

console.log('\n[12] 配额检查');
{
  const plan = { bytes: 1024 };
  check(B.quotaCheck(plan).ok === true, '1KB 远低于配额');
  check(B.quotaCheck({ bytes: B.QUOTA_BYTES + 1 }).ok === false, '超过 10MB 被拦下');
  check(B.quotaCheck({ bytes: B.QUOTA_BYTES }).ok === true, '正好等于配额放行');
}

console.log('');
if (fails === 0) {
  console.log('全部通过');
  process.exit(0);
}
console.log(fails + ' 项失败');
process.exit(1);
